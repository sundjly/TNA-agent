//go:build !linux

package main

// 只有 Linux 上的网页引擎要靠 bwrap 建沙箱，见 sandbox_linux.go。
const (
	sandboxOff  = "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"
	sandboxNote = "TNA_WEB_SANDBOX_OFF"
)

func ensureWebSandbox() {}
