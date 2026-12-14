package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/coder/websocket"
)

func TestFramesGoAsTheyCame(t *testing.T) {
	var wire bytes.Buffer
	writeFrame(&wire, frameData, 7, []byte("hello"))
	writeFrame(&wire, framePing, 0, nil)
	first, err := readFrame(&wire)
	if err != nil || first.kind != frameData || first.stream != 7 || string(first.payload) != "hello" {
		t.Fatalf("got %+v, %v", first, err)
	}
	second, err := readFrame(&wire)
	if err != nil || second.kind != framePing || len(second.payload) != 0 {
		t.Fatalf("got %+v, %v", second, err)
	}
	// A length no frame has is not waited for.
	if _, err := readFrame(bytes.NewReader([]byte{frameData, 0, 0, 0, 1, 0xff, 0xff, 0xff, 0xff})); err == nil {
		t.Fatal("a frame of 4 GB was taken")
	}
}

func TestTheDaemonIsKeptOnlyWithTheHashAnnounced(t *testing.T) {
	daemon := bytes.Repeat([]byte("daemon"), 30_000)
	sum := sha256.Sum256(daemon)
	send := func(hash string) error {
		here, there := net.Pipe()
		defer here.Close()
		go func() {
			defer there.Close()
			for at := 0; at < len(daemon); at += chunk {
				if writeFrame(there, frameDaemon, 0, daemon[at:min(at+chunk, len(daemon))]) != nil {
					return
				}
			}
		}()
		return receiveDaemon(here, filepath.Join(t.TempDir(), "pi-env"), hash, len(daemon))
	}
	if err := send(strings.Repeat("0", 64)); err == nil {
		t.Fatal("a daemon of another hash was kept")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "pi-env")
	here, there := net.Pipe()
	go func() {
		writeFrame(there, frameDaemon, 0, daemon[:chunk])
		writeFrame(there, frameDaemon, 0, daemon[chunk:])
	}()
	if err := receiveDaemon(here, path, hex.EncodeToString(sum[:]), len(daemon)); err != nil {
		t.Fatal(err)
	}
	if fileHash(path) != hex.EncodeToString(sum[:]) {
		t.Fatal("the daemon is not what was sent")
	}
	if info, _ := os.Stat(path); info.Mode()&0o111 == 0 {
		t.Fatal("the daemon cannot be run")
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "pi-env-*")); len(left) != 0 {
		t.Fatalf("left behind: %v", left)
	}
}

func TestWorkStartsWhereTheSettingsSay(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	for wanted, expected := range map[string]string{"": filepath.Join(home, "sciencelab"), "~": home, "~/lab/data": filepath.Join(home, "lab", "data"), filepath.Join(home, "else"): filepath.Join(home, "else")} {
		folder, err := workFolder(&Config{Folder: wanted})
		if err != nil || folder != expected {
			t.Fatalf("%q: got %q, %v", wanted, folder, err)
		}
		if info, err := os.Stat(folder); err != nil || !info.IsDir() {
			t.Fatalf("%q was not made", folder)
		}
	}
}

func TestTheServerIsAWebSocketAddress(t *testing.T) {
	for _, address := range []string{"wss://superpi.example.com/device/connect", "ws://10.0.0.5:8080/device/connect"} {
		if err := checkServer(address); err != nil {
			t.Fatalf("%s: %v", address, err)
		}
	}
	for _, address := range []string{"10.0.0.5:30443", "https://superpi.example.com/device/connect", "wss:///device/connect", ""} {
		if checkServer(address) == nil {
			t.Fatalf("%q was taken", address)
		}
	}
}

// TestTLSGoesInsideTheWebSocket has a service that ends TLS inside a WebSocket, as the pods do: the device reaches it
// with its pin and its key, and nothing else that answers there.
func TestTLSGoesInsideTheWebSocket(t *testing.T) {
	service, err := identity(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	device, err := identity(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(service.Certificate[0])
	shown := make(chan []byte, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		conn := tls.Server(websocket.NetConn(r.Context(), ws, websocket.MessageBinary), &tls.Config{
			MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{service}, ClientAuth: tls.RequireAnyClientCert})
		defer conn.Close()
		if conn.Handshake() != nil {
			return
		}
		shown <- conn.ConnectionState().PeerCertificates[0].Raw
		io.Copy(conn, conn)
	}))
	defer server.Close()
	address := "ws" + strings.TrimPrefix(server.URL, "http") + "/device/connect"

	conn, err := dial(address, hex.EncodeToString(sum[:]), device)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if !bytes.Equal(<-shown, device.Certificate[0]) {
		t.Fatal("the service saw another certificate")
	}
	// More than a TLS record and a WebSocket message hold comes back whole, in its order.
	much := bytes.Repeat([]byte("abcdefgh"), 300_000)
	go conn.Write(much)
	back := make([]byte, len(much))
	if _, err := io.ReadFull(conn, back); err != nil || !bytes.Equal(back, much) {
		t.Fatalf("got back %d bytes: %v", len(back), err)
	}
	if _, err := dial(address, strings.Repeat("0", 64), device); err == nil || !strings.Contains(err.Error(), "not the server the package came from") {
		t.Fatalf("another pin was taken: %v", err)
	}
}

func TestTheKeyIsMadeOnceAndKept(t *testing.T) {
	dir := t.TempDir()
	first, err := identity(dir)
	if err != nil {
		t.Fatal(err)
	}
	second, err := identity(dir)
	if err != nil || !bytes.Equal(first.Certificate[0], second.Certificate[0]) {
		t.Fatal("a second start made another key")
	}
	if info, _ := os.Stat(filepath.Join(dir, "device.key")); info.Mode().Perm() != 0o600 {
		t.Fatalf("the key is readable by others: %v", info.Mode())
	}
}
