//go:build linux

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// 页面进程的沙箱。
//
// 系统的网页引擎（WebKitGTK）用 bwrap 给页面进程建沙箱，bwrap 要建一个用户命名空间。
// Ubuntu 24.04 起默认不让没有 AppArmor 授权的程序这么做：bwrap 报
// 「setting up uid map: Permission denied」，网页引擎随即中止，应用一个窗口都开不出来。
//
//   - .deb 装的带着授权（/etc/apparmor.d/tna-desktop，见 scripts/deb-apparmor.js），沙箱照常开着。
//   - AppImage、解压到目录里的没法带：启动时先试一次 bwrap，做不成就关掉页面沙箱再开。
//     关掉的只是这一层；页面仍然碰不到外壳（见 host.go），只能去它自己那台服务器。

const (
	// 网页引擎认的开关
	sandboxOff = "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"
	// 留给自己看的记号：是这里关的，日志里记一笔
	sandboxNote = "TNA_WEB_SANDBOX_OFF"
)

// bwrapWorks 照网页引擎的做法试一次。只有 bwrap 明确说做不成才算不行：
// 没装、超时这些说不清的情况不动，让网页引擎自己处理。
func bwrapWorks() bool {
	path, err := exec.LookPath("bwrap")
	if err != nil {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err = exec.CommandContext(ctx, path, "--ro-bind", "/", "/", "true").Run()
	var failed *exec.ExitError
	return !(errors.As(err, &failed) && ctx.Err() == nil)
}

// ensureWebSandbox 在沙箱做不成的系统上带着开关把自己重新跑一遍。
// 开关要在网页引擎装载之前就在进程环境里，所以是换掉整个进程，不是改个变量。
func ensureWebSandbox() {
	if !needsSandboxOff(os.Getenv, bwrapWorks) {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	// 换不成就照原样往下走
	_ = syscall.Exec(exe, os.Args, append(os.Environ(), sandboxOff+"=1", sandboxNote+"=1"))
}
