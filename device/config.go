package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"flag"
	"fmt"
	"io"
	"math/big"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/coder/websocket"
)

// Config is device.json: what the package brought. Everything else the program keeps is beside it: its key and
// certificate, the daemon, its log.
type Config struct {
	// Server is where the service takes devices: a `wss://` or `ws://` URL.
	Server string `json:"server"`
	// Pin is the SHA-256 of the service's certificate, in hex: the only one the device talks to.
	Pin string `json:"pin"`
	// Device is the device's id at the service.
	Device string `json:"device"`
	// Code binds this machine's key to the device, once. It is taken out of the file when it was used.
	Code string `json:"code,omitempty"`
	Name string `json:"name"`
	// Folder is where work starts here; empty: `superpi` in the user's home.
	Folder string `json:"folder,omitempty"`

	path string
}

// Dir is where the settings are, and with them everything the program keeps.
func (c *Config) Dir() string { return filepath.Dir(c.path) }

func (c *Config) save() error {
	text, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(c.path, append(text, '\n'), 0o600)
}

// configFlag adds `--config` to a command's flags: by default device.json beside the program.
func configFlag(flags *flag.FlagSet) *string {
	beside := "device.json"
	if exe, err := os.Executable(); err == nil {
		beside = filepath.Join(filepath.Dir(exe), "device.json")
	}
	return flags.String("config", beside, "the device's settings")
}

func loadConfig(path string) (*Config, error) {
	text, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("no settings at %s: run the program from the folder the package unpacked to", path)
	}
	config := &Config{}
	if err := json.Unmarshal(text, config); err != nil {
		return nil, fmt.Errorf("%s is not readable: %v", path, err)
	}
	if config.Server == "" || config.Device == "" || len(config.Pin) != 64 {
		return nil, fmt.Errorf("%s names no server, device or certificate", path)
	}
	if err := checkServer(config.Server); err != nil {
		return nil, fmt.Errorf("%s: %v: download the device's package again", path, err)
	}
	if config.path, err = filepath.Abs(path); err != nil {
		return nil, err
	}
	return config, nil
}

// identity is the machine's own key and certificate, made at the first start and kept: the key never leaves the machine.
func identity(dir string) (tls.Certificate, error) {
	certFile, keyFile := filepath.Join(dir, "device.crt"), filepath.Join(dir, "device.key")
	if cert, err := tls.LoadX509KeyPair(certFile, keyFile); err == nil {
		return cert, nil
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	// The service knows the certificate by its hash and reads nothing in it: the dates only have to be there.
	template := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "superpi-device"},
		NotBefore: time.Now().Add(-24 * time.Hour), NotAfter: time.Now().AddDate(50, 0, 0),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	secret, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return tls.Certificate{}, err
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: secret}), 0o600); err != nil {
		return tls.Certificate{}, err
	}
	if err := os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644); err != nil {
		return tls.Certificate{}, err
	}
	return tls.LoadX509KeyPair(certFile, keyFile)
}

// checkServer tells whether an address is one the service takes devices at: a WebSocket URL.
func checkServer(address string) error {
	parsed, err := url.Parse(address)
	if err != nil || (parsed.Scheme != "wss" && parsed.Scheme != "ws") || parsed.Host == "" {
		return fmt.Errorf("the server %q is not a wss:// or ws:// address", address)
	}
	return nil
}

// dial connects to the service: over a WebSocket to `address`, inside which TLS goes to the service itself, whatever
// ends the outer HTTPS on the way. Only to the one whose certificate has the pinned hash, and as the holder of `cert`.
func dial(address, pin string, cert tls.Certificate) (*tls.Conn, error) {
	if err := checkServer(address); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, address, nil)
	if err != nil {
		return nil, err
	}
	// The service's messages are TLS records, each far under this.
	ws.SetReadLimit(16 << 20)
	conn := tls.Client(websocket.NetConn(context.Background(), ws, websocket.MessageBinary), &tls.Config{
		MinVersion: tls.VersionTLS13,
		// The certificate is known by its hash, which the package brought: no name, date or authority is asked of it.
		InsecureSkipVerify: true,
		VerifyConnection: func(state tls.ConnectionState) error {
			if len(state.PeerCertificates) == 0 {
				return fmt.Errorf("the server showed no certificate")
			}
			sum := sha256.Sum256(state.PeerCertificates[0].Raw)
			if !strings.EqualFold(hex.EncodeToString(sum[:]), pin) {
				return fmt.Errorf("this is not the server the package came from: its certificate is another")
			}
			return nil
		},
		GetClientCertificate: func(*tls.CertificateRequestInfo) (*tls.Certificate, error) { return &cert, nil },
	})
	if err := conn.HandshakeContext(ctx); err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

// system is this machine as the service names systems: Node's names, as pi-env's daemons have them.
func system() (string, string) {
	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	return runtime.GOOS, arch
}

func daemonName() string {
	if runtime.GOOS == "windows" {
		return "pi-env.exe"
	}
	return "pi-env"
}

// fileHash is a file's SHA-256 in hex, or "" when it cannot be read.
func fileHash(path string) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	sum := sha256.New()
	if _, err := io.Copy(sum, file); err != nil {
		return ""
	}
	return hex.EncodeToString(sum.Sum(nil))
}

// workFolder is where work starts on this machine, made when it is not there: the one the settings name (`~` is the
// user's home), or `sciencelab` in the user's home.
func workFolder(config *Config) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	folder := config.Folder
	switch {
	case folder == "":
		folder = filepath.Join(home, "sciencelab")
	case folder == "~":
		folder = home
	case strings.HasPrefix(folder, "~/") || strings.HasPrefix(folder, `~\`):
		folder = filepath.Join(home, folder[2:])
	}
	if folder, err = filepath.Abs(folder); err != nil {
		return "", err
	}
	return folder, os.MkdirAll(folder, 0o755)
}
