package core

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// 从程序坞或开始菜单启动的应用拿不到终端里的 PATH，也就找不到 claude、codex、git、node。
// 用本人的登录 shell 跑一遍，把里面设好的环境补进来。

const envMark = "__TNA_ENV__"

// PrintEnvFlag 是应用自己认的参数：只把环境打印成 JSON 就退出。
const PrintEnvFlag = "--tna-print-env"

// shell 自己的状态，带过来只会添乱
var skipEnv = regexp.MustCompile(`^(_|SHLVL|PWD|OLDPWD|TERM.*|PS\d|TNA_BACKGROUND)$`)

// PrintEnv 把当前进程的环境写成两个记号夹着的 JSON。各家 shell 与 env 命令的写法不一样，由应用自己打印就都认。
func PrintEnv(w io.Writer) {
	raw, _ := json.Marshal(EnvMap(os.Environ()))
	fmt.Fprintf(w, "%s%s%s", envMark, raw, envMark)
}

// EnvMap 把 KEY=VALUE 的列表变成表。
func EnvMap(list []string) map[string]string {
	out := make(map[string]string, len(list))
	for _, item := range list {
		if name, value, ok := strings.Cut(item, "="); ok && name != "" {
			out[name] = value
		}
	}
	return out
}

// EnvList 是 EnvMap 反过来。
func EnvList(env map[string]string) []string {
	out := make([]string, 0, len(env))
	for name, value := range env {
		out = append(out, name+"="+value)
	}
	return out
}

// ParseEnv 从 shell 的输出里把那段 JSON 找出来；shell 启动时自己打印的欢迎语不碍事。
func ParseEnv(output string) map[string]string {
	parts := strings.Split(output, envMark)
	out := map[string]string{}
	if len(parts) < 2 {
		return out
	}
	var found map[string]any
	if json.Unmarshal([]byte(parts[1]), &found) != nil {
		return out
	}
	for name, value := range found {
		if text, ok := value.(string); ok && !skipEnv.MatchString(name) {
			out[name] = text
		}
	}
	return out
}

// MergeEnv：已经有的不覆盖；PATH 两边并起来，以 shell 里的顺序为先，最后补上常见目录。
func MergeEnv(base, found map[string]string, usual []string, separator string) map[string]string {
	out := map[string]string{}
	for name, value := range found {
		out[name] = value
	}
	for name, value := range base {
		out[name] = value
	}
	seen := map[string]bool{}
	var path []string
	for _, dir := range append(append(strings.Split(found["PATH"], separator), strings.Split(base["PATH"], separator)...), usual...) {
		if dir != "" && !seen[dir] {
			seen[dir] = true
			path = append(path, dir)
		}
	}
	out["PATH"] = strings.Join(path, separator)
	return out
}

// LoginEnv 用登录 shell 把应用自己再跑一遍（带 PrintEnvFlag），读回环境。Windows 上不做。
func LoginEnv(execPath string, base map[string]string, goos string) map[string]string {
	// Windows 上原样用：那边的变量名不分大小写（多半写成 Path），再补一个 PATH 反而会盖掉它
	if goos == "windows" {
		out := map[string]string{}
		for name, value := range base {
			out[name] = value
		}
		return out
	}
	shell := base["SHELL"]
	if shell == "" {
		shell = "/bin/bash"
		if goos == "darwin" {
			shell = "/bin/zsh"
		}
	}
	script := Quote(execPath) + " " + PrintEnvFlag
	// 装了 oh-my-zsh 之类的会慢几秒；超时就用现有的
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, shell, "-ilc", script)
	env := map[string]string{}
	for name, value := range base {
		env[name] = value
	}
	env["DISABLE_AUTO_UPDATE"] = "true"
	cmd.Env = EnvList(env)
	// shell 起的后台进程抓着管道不放时不跟着等
	cmd.WaitDelay = time.Second
	hide(cmd)
	output, _ := cmd.Output()
	var usual []string
	usual = append(usual, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin")
	if home := base["HOME"]; home != "" {
		for _, dir := range []string{".local/bin", ".npm-global/bin", ".bun/bin", ".cargo/bin"} {
			usual = append(usual, home+"/"+dir)
		}
	}
	return MergeEnv(base, ParseEnv(string(output)), usual, ":")
}

// Quote 给 sh 用：单引号包起来，里面的单引号换成 '\”。
func Quote(text string) string {
	return "'" + strings.ReplaceAll(text, "'", `'\''`) + "'"
}
