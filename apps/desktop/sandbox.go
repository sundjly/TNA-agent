package main

import (
	"errors"
	"os/exec"
	"strings"
)

// 页面进程的沙箱（只有 Linux 上有这回事，细节见 sandbox_linux.go）。
// 这里是和系统无关的判断，哪个系统上都测得到。

const (
	// 网页引擎认的开关：设了、且不是 "0"，页面沙箱就关着
	sandboxOff = "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"
	// 留给自己看的记号：开关是这个应用设的，不是人设的
	sandboxNote = "TNA_WEB_SANDBOX_OFF"
)

// webSandboxOff：这次是应用自己把页面沙箱关掉的。
var webSandboxOff bool

// needsSandboxOff：人没有自己设过开关（设成什么都算设过，空的也算）、而沙箱又做不成时，要关掉页面沙箱。
func needsSandboxOff(lookup func(string) (string, bool), works func() bool) bool {
	if _, set := lookup(sandboxOff); set {
		return false
	}
	return !works()
}

// probeFailed：试 bwrap 的结果里，只有它自己明确说做不成才算。
// 起不来、超时被杀这些说不清的不算，让网页引擎自己处理。
func probeFailed(err error, timedOut bool) bool {
	var exited *exec.ExitError
	return !timedOut && errors.As(err, &exited) && exited.ExitCode() > 0
}

// without 返回去掉了这几个名字的环境。
func without(environ []string, names ...string) []string {
	kept := make([]string, 0, len(environ))
next:
	for _, entry := range environ {
		for _, name := range names {
			if strings.HasPrefix(entry, name+"=") {
				continue next
			}
		}
		kept = append(kept, entry)
	}
	return kept
}
