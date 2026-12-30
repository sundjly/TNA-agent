//go:build !linux

package main

import "github.com/egoist/mygo"

// 只有 Linux 上的网页引擎要靠 bwrap 建沙箱，见 sandbox_linux.go。
func ensureWebSandbox() {}

func openExternal(url string) error { return mygo.Shell.OpenExternal(url) }
func openPath(path string) error    { return mygo.Shell.OpenPath(path) }
