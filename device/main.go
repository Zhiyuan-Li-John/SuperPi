// superpi-device is the program a person installs on a machine of theirs to make it one their agents work on. It dials
// the service, which never dials the machine: one TLS connection that it keeps open, on which the service starts
// pi-env's daemon here, as ssh does on a machine it reaches. Nothing else is installed, and no port is opened.
//
// The machine trusts one certificate, the service's, by its SHA-256 (`pin` in device.json, which came with the
// package). The service knows the machine by the certificate the machine made for itself at its first start: the first
// connection binds it to the device with the package's one-time code, and every later one proves the key again, as TLS
// does for a client's certificate.
//
//	superpi-device install      copies itself beside its settings, connects once, and starts with the system from then on
//	superpi-device run          connects, and stays connected (what the installed service runs)
//	superpi-device uninstall    stops it and removes what install made
//	superpi-device pipe ...     the service's own side: one daemon on a device as this process's stdin and stdout
package main

import (
	"fmt"
	"log"
	"os"
	"strings"
)

// version is the commit the program was built from.
var version = "dev"

func main() {
	log.SetFlags(log.LstdFlags)
	command, args := "run", os.Args[1:]
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		command, args = args[0], args[1:]
	}
	var err error
	switch command {
	case "run":
		err = run(args)
	case "install":
		err = install(args)
	case "uninstall":
		err = uninstall(args)
	case "pipe":
		err = pipe(args)
	case "version":
		fmt.Println(version)
	default:
		err = fmt.Errorf("usage: superpi-device install | run | uninstall | version")
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "superpi-device:", err)
		os.Exit(1)
	}
}
