package main

import (
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"
)

// What goes over the connection: frames of `kind (1 byte) | stream (4 bytes) | length (4 bytes) | payload`, numbers
// big-endian. A stream is one daemon the service started here; its DATA is the daemon's stdin one way and its stdout the
// other, which is all pi-env needs of a transport.
const (
	frameHello   = 1 // device: who it is, as JSON
	frameWelcome = 2 // service: it is known, and the daemon it is to run, as JSON
	frameRefused = 3 // service: why not, as JSON
	frameDaemon  = 4 // service: a piece of the daemon's file, after a WELCOME that announced it
	frameOpen    = 5 // service: start a daemon with these arguments, as JSON
	frameData    = 6
	frameClose   = 7 // service: stop the daemon; device: the daemon ended
	framePing    = 8 // device
	framePong    = 9 // service

	maxFrame = 1 << 20
	chunk    = 64 << 10
	// The device says something this often, and gives the service up when it heard nothing three times as long.
	beat = 15 * time.Second
)

type frame struct {
	kind    byte
	stream  uint32
	payload []byte
}

func readFrame(from io.Reader) (frame, error) {
	var head [9]byte
	if _, err := io.ReadFull(from, head[:]); err != nil {
		return frame{}, err
	}
	size := binary.BigEndian.Uint32(head[5:])
	if size > maxFrame {
		return frame{}, fmt.Errorf("a frame of %d bytes", size)
	}
	payload := make([]byte, size)
	_, err := io.ReadFull(from, payload)
	return frame{head[0], binary.BigEndian.Uint32(head[1:5]), payload}, err
}

func writeFrame(to io.Writer, kind byte, stream uint32, payload []byte) error {
	packet := make([]byte, 9+len(payload))
	packet[0] = kind
	binary.BigEndian.PutUint32(packet[1:5], stream)
	binary.BigEndian.PutUint32(packet[5:9], uint32(len(payload)))
	copy(packet[9:], payload)
	_, err := to.Write(packet)
	return err
}

// refused is the service's no: to a device it does not know, or whose key is not the one it was bound to.
type refused struct{ reason string }

func (r refused) Error() string { return r.reason }

type welcome struct {
	// Daemon is the daemon the device is to run, when the one it has is another: its pieces follow.
	Daemon *struct {
		Hash string `json:"hash"`
		Size int    `json:"size"`
	} `json:"daemon"`
}

// greet connects and says who the device is; the service's answer is the welcome, or the refusal as an error. A code
// that was used is taken out of the settings.
func greet(config *Config, cert tls.Certificate, folder, daemon string) (*tls.Conn, welcome, error) {
	conn, err := dial(config.Server, config.Pin, cert)
	if err != nil {
		return nil, welcome{}, err
	}
	fail := func(err error) (*tls.Conn, welcome, error) {
		conn.Close()
		return nil, welcome{}, err
	}
	host, _ := os.Hostname()
	platform, arch := system()
	hello, _ := json.Marshal(map[string]string{"device": config.Device, "code": config.Code, "version": version,
		"os": platform, "arch": arch, "host": host, "folder": folder, "daemon": daemon})
	conn.SetDeadline(time.Now().Add(30 * time.Second))
	if err := writeFrame(conn, frameHello, 0, hello); err != nil {
		return fail(err)
	}
	answer, err := readFrame(conn)
	if err != nil {
		return fail(err)
	}
	conn.SetDeadline(time.Time{})
	switch answer.kind {
	case frameWelcome:
		var said welcome
		if err := json.Unmarshal(answer.payload, &said); err != nil {
			return fail(err)
		}
		if config.Code != "" {
			config.Code = ""
			if err := config.save(); err != nil {
				log.Printf("the code stays in %s: %v", config.path, err)
			}
		}
		return conn, said, nil
	case frameRefused:
		var said struct {
			Error string `json:"error"`
		}
		json.Unmarshal(answer.payload, &said)
		return fail(refused{said.Error})
	}
	return fail(fmt.Errorf("the server answered with frame %d", answer.kind))
}

func run(args []string) error {
	flags := flag.NewFlagSet("run", flag.ExitOnError)
	path := configFlag(flags)
	flags.Parse(args)
	config, err := loadConfig(*path)
	if err != nil {
		return err
	}
	release, err := lock(filepath.Join(config.Dir(), "device.lock"))
	if err != nil {
		return fmt.Errorf("the device is already connected by another process")
	}
	defer release()
	os.Remove(connectedPath(config.Dir()))
	logTo(filepath.Join(config.Dir(), "device.log"))
	cert, err := identity(config.Dir())
	if err != nil {
		return err
	}
	folder, err := workFolder(config)
	if err != nil {
		return err
	}
	log.Printf("superpi-device %s: %s as %s, work in %s", version, config.Server, config.Name, folder)
	wait := time.Second
	for {
		started := time.Now()
		err := serve(config, cert, folder)
		var no refused
		switch {
		case errors.As(err, &no):
			// The device was removed there, or the package is of another time: asking again soon changes nothing.
			log.Printf("refused: %s", no.reason)
			wait = 5 * time.Minute
		case time.Since(started) > time.Minute:
			log.Print(err)
			wait = time.Second
		default:
			log.Print(err)
			wait = min(wait*2, time.Minute)
		}
		time.Sleep(wait)
	}
}

// connectedPath is the file that is there while the program is connected: how install knows the program it started
// reached the service.
func connectedPath(dir string) string { return filepath.Join(dir, "connected") }

// serve is one connection, from its hello to its end.
func serve(config *Config, cert tls.Certificate, folder string) error {
	daemon := daemonPath(config.Dir())
	conn, said, err := greet(config, cert, folder, fileHash(daemon))
	if err != nil {
		return fmt.Errorf("not connected: %w", err)
	}
	defer conn.Close()
	if said.Daemon != nil {
		if err := receiveDaemon(conn, daemon, said.Daemon.Hash, said.Daemon.Size); err != nil {
			return fmt.Errorf("not connected: the daemon did not arrive: %v", err)
		}
		log.Printf("daemon %s", said.Daemon.Hash[:12])
	}
	log.Printf("connected")
	os.WriteFile(connectedPath(config.Dir()), nil, 0o644)
	defer os.Remove(connectedPath(config.Dir()))
	link := &link{conn: conn, daemon: daemon, folder: folder, streams: map[uint32]*stream{}}
	defer link.end()
	done := make(chan struct{})
	defer close(done)
	go func() {
		ticker := time.NewTicker(beat)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if link.send(framePing, 0, nil) != nil {
					return
				}
			case <-done:
				return
			}
		}
	}()
	for {
		conn.SetReadDeadline(time.Now().Add(3 * beat))
		got, err := readFrame(conn)
		if err != nil {
			return fmt.Errorf("disconnected: %w", err)
		}
		switch got.kind {
		case frameOpen:
			link.open(got.stream, got.payload)
		case frameData:
			link.write(got.stream, got.payload)
		case frameClose:
			link.close(got.stream)
		}
	}
}

// daemonPath is where the daemon is kept: beside the settings.
func daemonPath(dir string) string { return filepath.Join(dir, daemonName()) }

// receiveDaemon takes the daemon's file from the service and puts it in place once its hash is the one announced.
func receiveDaemon(conn net.Conn, path, hash string, size int) error {
	if size <= 0 || size > 64<<20 {
		return fmt.Errorf("a daemon of %d bytes", size)
	}
	fresh, err := os.CreateTemp(filepath.Dir(path), "pi-env-*")
	if err != nil {
		return err
	}
	defer os.Remove(fresh.Name())
	defer fresh.Close()
	sum := sha256.New()
	for got := 0; got < size; {
		conn.SetReadDeadline(time.Now().Add(time.Minute))
		piece, err := readFrame(conn)
		if err != nil {
			return err
		}
		if piece.kind != frameDaemon {
			return fmt.Errorf("frame %d in the middle of the daemon", piece.kind)
		}
		got += len(piece.payload)
		sum.Write(piece.payload)
		if _, err := fresh.Write(piece.payload); err != nil {
			return err
		}
	}
	if hex.EncodeToString(sum.Sum(nil)) != hash {
		return fmt.Errorf("its hash is not the one announced")
	}
	if err := fresh.Close(); err != nil {
		return err
	}
	if err := os.Chmod(fresh.Name(), 0o755); err != nil {
		return err
	}
	// Windows does not replace a file that runs; the daemons of the connection before were stopped, and end in a moment.
	for attempt := 0; ; attempt++ {
		if err = os.Rename(fresh.Name(), path); err == nil || attempt == 20 {
			return err
		}
		time.Sleep(250 * time.Millisecond)
	}
}

// link is the connection with the daemons the service started over it.
type link struct {
	conn    net.Conn
	daemon  string
	folder  string
	sending sync.Mutex
	mutex   sync.Mutex
	streams map[uint32]*stream
}

// stream is one daemon: what the service sends is its stdin, what it prints goes back.
type stream struct {
	input chan []byte
	done  chan struct{}
	once  sync.Once
}

func (s *stream) stop() { s.once.Do(func() { close(s.done) }) }

func (l *link) send(kind byte, stream uint32, payload []byte) error {
	l.sending.Lock()
	defer l.sending.Unlock()
	// A service that takes nothing for this long is gone, whatever the connection says.
	l.conn.SetWriteDeadline(time.Now().Add(2 * time.Minute))
	err := writeFrame(l.conn, kind, stream, payload)
	if err != nil {
		l.conn.Close()
	}
	return err
}

func (l *link) get(id uint32) *stream {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	return l.streams[id]
}

// open starts a daemon for the stream. The service starts nothing else here: the program is the daemon it sent, and
// its arguments are those of `serve`.
func (l *link) open(id uint32, payload []byte) {
	var request struct {
		Args []string `json:"args"`
	}
	fail := func(reason string) {
		log.Printf("stream %d: %s", id, reason)
		l.send(frameClose, id, []byte(reason))
	}
	if json.Unmarshal(payload, &request) != nil || len(request.Args) == 0 || request.Args[0] != "serve" {
		fail("not a daemon's arguments")
		return
	}
	if l.get(id) != nil {
		fail("the stream is open")
		return
	}
	command := exec.Command(l.daemon, request.Args...)
	command.Dir = l.folder
	stdin, _ := command.StdinPipe()
	stdout, _ := command.StdoutPipe()
	command.Stderr = &lines{prefix: fmt.Sprintf("stream %d: ", id)}
	if err := command.Start(); err != nil {
		fail(fmt.Sprintf("the daemon does not start: %v", err))
		return
	}
	s := &stream{input: make(chan []byte, 64), done: make(chan struct{})}
	l.mutex.Lock()
	l.streams[id] = s
	l.mutex.Unlock()
	log.Printf("stream %d: daemon %d", id, command.Process.Pid)
	// The daemon's stdin: what arrives, in its order; and its end, at which the daemon stops what it started and exits.
	go func() {
		for open := true; open; {
			select {
			case data := <-s.input:
				if _, err := stdin.Write(data); err != nil {
					s.stop()
				}
			case <-s.done:
				open = false
			}
		}
		stdin.Close()
		timer := time.AfterFunc(5*time.Second, func() { command.Process.Kill() })
		command.Wait()
		timer.Stop()
		log.Printf("stream %d: ended", id)
	}()
	go func() {
		buffer := make([]byte, chunk)
		for {
			n, err := stdout.Read(buffer)
			if n > 0 && l.send(frameData, id, buffer[:n]) != nil {
				break
			}
			if err != nil {
				break
			}
		}
		l.mutex.Lock()
		if l.streams[id] == s {
			delete(l.streams, id)
		}
		l.mutex.Unlock()
		s.stop()
		l.send(frameClose, id, nil)
	}()
}

func (l *link) write(id uint32, data []byte) {
	if s := l.get(id); s != nil {
		select {
		case s.input <- data:
		case <-s.done:
		}
	}
}

func (l *link) close(id uint32) {
	if s := l.get(id); s != nil {
		s.stop()
	}
}

// end stops every daemon: what the service started lives no longer than the connection it started it over.
func (l *link) end() {
	l.conn.Close()
	l.mutex.Lock()
	defer l.mutex.Unlock()
	for _, s := range l.streams {
		s.stop()
	}
}

// lines writes what a daemon says about itself to the log, line by line.
type lines struct {
	prefix string
	rest   []byte
}

func (w *lines) Write(data []byte) (int, error) {
	w.rest = append(w.rest, data...)
	for {
		end := -1
		for i, b := range w.rest {
			if b == '\n' {
				end = i
				break
			}
		}
		if end < 0 {
			break
		}
		log.Printf("%s%s", w.prefix, w.rest[:end])
		w.rest = w.rest[end+1:]
	}
	if len(w.rest) > 4096 {
		w.rest = w.rest[:0]
	}
	return len(data), nil
}

// logTo adds a file to where the log goes, which is all there is to read where the program runs without a terminal.
// The file starts again when it grew large.
func logTo(path string) {
	if info, err := os.Stat(path); err == nil && info.Size() > 4<<20 {
		os.Rename(path, path+".1")
	}
	if file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
		log.SetOutput(io.MultiWriter(os.Stderr, file))
	}
}
