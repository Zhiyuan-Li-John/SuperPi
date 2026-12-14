package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// What the installed program is called where systems keep what starts with them.
const (
	unitName  = "superpi-device.service"
	agentName = "com.superpi.device"
	runName   = "SuperPiDevice"
)

// installDir is where the program lives once installed, with its settings, its key and the daemon: in the home of the
// user it runs as, who is the user agents work as on this machine.
func installDir() (string, error) {
	if local := os.Getenv("LOCALAPPDATA"); runtime.GOOS == "windows" && local != "" {
		return filepath.Join(local, "superpi-device"), nil
	}
	home, err := os.UserHomeDir()
	return filepath.Join(home, ".superpi-device"), err
}

// install puts the program and the package's settings in their place, connects once, which binds this machine's key to
// the device and tells the person at once what the service says, and has the system start the program from then on.
func install(args []string) error {
	flags := flag.NewFlagSet("install", flag.ExitOnError)
	path := configFlag(flags)
	flags.Parse(args)
	config, err := loadConfig(*path)
	if err != nil {
		return err
	}
	dir, err := installDir()
	if err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	program := filepath.Join(dir, filepath.Base(exe))
	// A program installed before gives way: it holds the place, and under Windows its file.
	stop(dir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if exe != program {
		if err := copyFile(exe, program); err != nil {
			return err
		}
	}
	config.path = filepath.Join(dir, "device.json")
	if err := config.save(); err != nil {
		return err
	}
	cert, err := identity(dir)
	if err != nil {
		return err
	}
	folder, err := workFolder(config)
	if err != nil {
		return err
	}
	conn, _, err := greet(config, cert, folder, fileHash(daemonPath(dir)))
	if err != nil {
		return fmt.Errorf("服务器没有接受这台设备：%v", err)
	}
	conn.Close()
	fmt.Printf("已连接到 %s，这台设备是 %s，工作目录 %s\n", config.Server, config.Name, folder)
	if err := start(dir, program); err != nil {
		fmt.Printf("没能设置为开机自动启动（%v）。现在可以手动运行：\n  %s run\n", err, program)
		return nil
	}
	fmt.Printf("已安装到 %s，会随系统自动启动。卸载：%s uninstall\n", dir, program)
	// What the system started is not what was run here: it has to reach the service by itself.
	for waited := 0; waited < 60; waited++ {
		if _, err := os.Stat(connectedPath(dir)); err == nil {
			fmt.Println("连接程序已在后台运行并连上了服务器。")
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	fmt.Printf("但后台启动的连接程序还没有连上服务器，原因见 %s\n", filepath.Join(dir, "device.log"))
	if runtime.GOOS == "darwin" {
		fmt.Println("macOS 第一次会询问是否允许 superpi-device 访问本地网络：请点“允许”（也可以在“系统设置 › 隐私与安全性 › 本地网络”里打开），之后它会自己连上。")
	}
	return nil
}

// uninstall stops the program and removes what install made: the key with it, so the device connects no more.
func uninstall([]string) error {
	dir, err := installDir()
	if err != nil {
		return err
	}
	stop(dir)
	if err := os.RemoveAll(dir); err != nil {
		fmt.Printf("已停止。请手动删除 %s\n", dir)
		return nil
	}
	fmt.Println("已卸载")
	return nil
}

func copyFile(from, to string) error {
	source, err := os.Open(from)
	if err != nil {
		return err
	}
	defer source.Close()
	fresh := to + ".new"
	target, err := os.OpenFile(fresh, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(target, source); err != nil {
		target.Close()
		return err
	}
	if err := target.Close(); err != nil {
		return err
	}
	// Windows frees a stopped program's file a moment after the program.
	for attempt := 0; ; attempt++ {
		if err = os.Rename(fresh, to); err == nil || attempt == 20 {
			return err
		}
		time.Sleep(250 * time.Millisecond)
	}
}

func quiet(name string, args ...string) error {
	if out, err := exec.Command(name, args...).CombinedOutput(); err != nil {
		return fmt.Errorf("%s: %s", name, strings.TrimSpace(string(out)+" "+err.Error()))
	}
	return nil
}

// unit is where systemd reads the program's unit, and how it is told: the system's, for root, or the user's own.
func unit() (string, []string, error) {
	if os.Geteuid() == 0 {
		return filepath.Join("/etc/systemd/system", unitName), nil, nil
	}
	home, err := os.UserHomeDir()
	return filepath.Join(home, ".config/systemd/user", unitName), []string{"--user"}, err
}

func agent() (string, string, error) {
	home, err := os.UserHomeDir()
	return filepath.Join(home, "Library/LaunchAgents", agentName+".plist"), "gui/" + strconv.Itoa(os.Getuid()), err
}

// start has the system run the program now and at every start: systemd under Linux, launchd under macOS, and under
// Windows the user's own programs that start when they log on.
func start(dir, program string) error {
	switch runtime.GOOS {
	case "linux":
		file, scope, err := unit()
		if err != nil {
			return err
		}
		wanted := "default.target"
		if len(scope) == 0 {
			wanted = "multi-user.target"
		}
		text := fmt.Sprintf("[Unit]\nDescription=super-pi device\nAfter=network-online.target\nWants=network-online.target\n\n"+
			"[Service]\nExecStart=%q run\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=%s\n", program, wanted)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
			return err
		}
		if err := quiet("systemctl", append(scope, "daemon-reload")...); err != nil {
			return err
		}
		if err := quiet("systemctl", append(scope, "enable", "--now", unitName)...); err != nil {
			return err
		}
		// A user's programs end when the user logs out, unless the system is told to keep them.
		if who, err := user.Current(); len(scope) > 0 && err == nil && quiet("loginctl", "enable-linger", who.Username) != nil {
			fmt.Printf("提示：退出登录后连接会断开。要一直保持连接，请运行：sudo loginctl enable-linger %s\n", who.Username)
		}
		return nil
	case "darwin":
		file, domain, err := agent()
		if err != nil {
			return err
		}
		text := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>%s</string>
<key>ProgramArguments</key><array><string>%s</string><string>run</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
</dict></plist>
`, agentName, program)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
			return err
		}
		return quiet("launchctl", "bootstrap", domain, file)
	case "windows":
		// A script host starts the program without a window, which the daemons it starts then share.
		script := filepath.Join(dir, "run.vbs")
		text := fmt.Sprintf("CreateObject(\"WScript.Shell\").Run \"\"\"%s\"\" run\", 0, False\r\n", program)
		if err := os.WriteFile(script, []byte(text), 0o644); err != nil {
			return err
		}
		if err := quiet("reg", "add", `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, "/v", runName, "/t", "REG_SZ",
			"/d", fmt.Sprintf(`wscript.exe "%s"`, script), "/f"); err != nil {
			return err
		}
		return quiet("wscript.exe", script)
	}
	return fmt.Errorf("%s 上没有自动启动的办法", runtime.GOOS)
}

// stop ends the installed program and takes it out of what starts with the system. What is not there is not an error.
func stop(dir string) {
	switch runtime.GOOS {
	case "linux":
		if file, scope, err := unit(); err == nil {
			quiet("systemctl", append(scope, "disable", "--now", unitName)...)
			os.Remove(file)
		}
	case "darwin":
		if file, domain, err := agent(); err == nil {
			quiet("launchctl", "bootout", domain+"/"+agentName)
			os.Remove(file)
		}
	case "windows":
		quiet("reg", "delete", `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, "/v", runName, "/f")
		quiet("taskkill", "/F", "/IM", "superpi-device.exe", "/FI", "PID ne "+strconv.Itoa(os.Getpid()))
		os.Remove(filepath.Join(dir, "run.vbs"))
	}
}
