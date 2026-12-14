package main

import (
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
)

// pipe is the service's own side of a device: one daemon on the device, as this process's stdin and stdout, which is
// what pi-env starts where it would start ssh. It connects to the pod that holds the device's connection, as the
// service itself: with the service's certificate, whose key only the service's pods have.
func pipe(args []string) error {
	flags := flag.NewFlagSet("pipe", flag.ExitOnError)
	server := flags.String("server", "", "the pod that holds the device's connection, a ws:// URL")
	identity := flags.String("identity", "", "the service's certificate and key")
	pin := flags.String("pin", "", "the SHA-256 of the service's certificate")
	device := flags.String("device", "", "the device's id")
	flags.Parse(args)
	cert, err := tls.LoadX509KeyPair(*identity, *identity)
	if err != nil {
		return err
	}
	conn, err := dial(*server, *pin, cert)
	if err != nil {
		return err
	}
	defer conn.Close()
	request, _ := json.Marshal(map[string]any{"device": *device, "args": flags.Args()})
	if _, err := conn.Write(append(request, '\n')); err != nil {
		return err
	}
	// The answer is one line; what follows it is the daemon's.
	var line []byte
	for one := make([]byte, 1); ; {
		if _, err := io.ReadFull(conn, one); err != nil {
			return fmt.Errorf("the connection ended before an answer: %v", err)
		}
		if one[0] == '\n' {
			break
		}
		if line = append(line, one[0]); len(line) > 4096 {
			return fmt.Errorf("no answer")
		}
	}
	var answer struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(line, &answer); err != nil {
		return err
	}
	if answer.Error != "" {
		return fmt.Errorf("%s", answer.Error)
	}
	go func() {
		io.Copy(conn, os.Stdin)
		conn.CloseWrite()
	}()
	_, err = io.Copy(os.Stdout, conn)
	return err
}
