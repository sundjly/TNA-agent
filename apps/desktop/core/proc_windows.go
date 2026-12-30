package core

import (
	"os/exec"
	"syscall"
)

// hide 不让子进程弹出黑窗口。
func hide(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
}
