//go:build linux

package main

import (
	"os/exec"
	"testing"
)

// 试 bwrap：只有它自己明确说做不成才算；没装、起不来、超时被杀都不算。
func TestOnlyAClearRefusalCountsAsNoSandbox(t *testing.T) {
	exit := func(script string) error { return exec.Command("sh", "-c", script).Run() }
	if !probeFailed(exit("exit 1"), false) {
		t.Error("bwrap 退出码 1 就是做不成")
	}
	for name, err := range map[string]error{"成了": exit("exit 0"), "没装": exec.Command("/no/such/bwrap").Run(), "被信号杀掉": exit("kill -9 $$")} {
		if probeFailed(err, false) {
			t.Errorf("%s：不该当成做不成", name)
		}
	}
	if probeFailed(exit("exit 1"), true) {
		t.Error("超时了说明不了什么")
	}
}
