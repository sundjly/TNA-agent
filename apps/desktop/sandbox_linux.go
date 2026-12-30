//go:build linux

package main

import (
	"context"
	"os"
	"os/exec"
	"time"

	"github.com/egoist/mygo"
)

// 页面进程的沙箱。
//
// 系统的网页引擎（WebKitGTK）用 bwrap 给页面进程建沙箱，bwrap 要建一个用户命名空间。
// Ubuntu 24.04 起默认不让没有 AppArmor 授权的程序这么做：bwrap 报
// 「setting up uid map: Permission denied」，网页引擎随即中止，应用一个窗口都开不出来。
//
//   - .deb 装的带着授权（/etc/apparmor.d/tna-desktop，见 scripts/deb-apparmor.js），沙箱照常开着。
//   - AppImage、解压到目录里的没法带：启动时先试一次 bwrap，做不成就关掉页面沙箱。
//     关掉的只是这一层；页面仍然碰不到外壳（见 host.go），只能去它自己那台服务器。
//
// 开关只管这个应用自己：不传给本机服务（main.go），也不传给替它打开链接的程序（openOutside）。

// bwrapWorks 照网页引擎的做法试一次：新的用户和进程命名空间，自己的 /dev、/proc、/tmp。
func bwrapWorks() bool {
	// 网页引擎用的是编译时写死的这一个，不看 PATH
	path := "/usr/bin/bwrap"
	if _, err := os.Stat(path); err != nil {
		if path, err = exec.LookPath("bwrap"); err != nil {
			return true
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := exec.CommandContext(ctx, path, "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "true").Run()
	return !probeFailed(err, ctx.Err() != nil)
}

// ensureWebSandbox 在沙箱做不成的系统上关掉页面沙箱。要在网页引擎起来之前调。
func ensureWebSandbox() {
	// 上一个自己（更新后重启的）留下的不算数：重新试
	if os.Getenv(sandboxNote) != "" {
		_ = os.Unsetenv(sandboxOff)
		_ = os.Unsetenv(sandboxNote)
	}
	if !needsSandboxOff(os.LookupEnv, bwrapWorks) {
		return
	}
	webSandboxOff = true
	_ = os.Setenv(sandboxOff, "1")
	_ = os.Setenv(sandboxNote, "1")
}

// openOutside 交给系统打开一个链接或文件。页面沙箱是应用自己关的时候，
// 不能让被叫起来的程序（比如同样用这个网页引擎的浏览器）把开关也继承走：自己叫 xdg-open，环境里去掉它。
func openOutside(target string, viaSystem func(string) error) error {
	if webSandboxOff {
		if path, err := exec.LookPath("xdg-open"); err == nil {
			cmd := exec.Command(path, target)
			cmd.Env = without(os.Environ(), sandboxOff, sandboxNote)
			if cmd.Start() == nil {
				go func() { _ = cmd.Wait() }()
				return nil
			}
		}
	}
	return viaSystem(target)
}

func openExternal(url string) error { return openOutside(url, mygo.Shell.OpenExternal) }
func openPath(path string) error    { return openOutside(path, mygo.Shell.OpenPath) }
