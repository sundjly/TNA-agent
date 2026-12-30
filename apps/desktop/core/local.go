package core

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
)

// 本机的 TNA 服务。macOS 与 Linux 直接用应用自带的 Node 跑；Windows 上在 WSL 里跑，因为 agent 和它们的命令都要 POSIX 环境。
// 一切都经过 `tna` 命令行，和人在终端里用的是同一套：谁先启动的都能互相认出来。

const nodeFlag = "--disable-warning=ExperimentalWarning"

var (
	readyWithin = 60 * time.Second
	minNode     = [2]int{22, 19}
)

// Decode：wsl.exe 自己的报错是 UTF-16，里面程序的输出是 UTF-8。
func Decode(raw []byte) string {
	if len(raw) > 1 && bytes.IndexByte(raw, 0) != -1 {
		units := make([]uint16, len(raw)/2)
		for i := range units {
			units[i] = uint16(raw[2*i]) | uint16(raw[2*i+1])<<8
		}
		return string(utf16.Decode(units))
	}
	return string(raw)
}

// LocalError 的 Detail 是给人看的细节；Setup 为真表示这台电脑还缺东西，不是出了故障。
type LocalError struct {
	Message, Detail string
	Setup           bool
}

func (e *LocalError) Error() string { return e.Message }

// Output 是一条命令跑完的结果。
type Output struct {
	Code           int
	Stdout, Stderr string
}

// CaptureFunc 跑一条命令并收下输出；input 不为 nil 时从标准输入给：密钥不能出现在命令行里。
type CaptureFunc func(command string, args []string, env map[string]string, input *string) Output

// Capture 是真的那个 CaptureFunc。env 为 nil 时用当前进程的环境。
func Capture(command string, args []string, env map[string]string, input *string) Output {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, command, args...)
	if env != nil {
		cmd.Env = EnvList(env)
	}
	if input != nil {
		// 对方先退了也没关系，看退出码就行
		cmd.Stdin = strings.NewReader(*input)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	cmd.WaitDelay = 2 * time.Second
	hide(cmd)
	err := cmd.Run()
	out := Output{Stdout: Decode(stdout.Bytes()), Stderr: Decode(stderr.Bytes())}
	if err != nil {
		out.Code = 1
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() > 0 {
			out.Code = exit.ExitCode()
		} else if out.Stderr == "" {
			out.Stderr = err.Error()
		}
	}
	return out
}

// Runner 说怎么把 tna 命令行跑起来。
type Runner struct {
	Command string
	Args    []string
	Env     map[string]string
	// Check 在第一次用之前跑一次：看这台电脑缺不缺东西
	Check func() error
	// Path 把人选的文件夹换成命令行认得的写法
	Path func(dir string) (string, error)
}

// NativeRunner 用应用自带的 Node 跑。
func NativeRunner(node, cli string) *Runner {
	return &Runner{Command: node, Args: []string{nodeFlag, cli}, Env: map[string]string{}, Check: func() error { return nil }, Path: func(dir string) (string, error) { return dir, nil }}
}

var (
	wslShare    = regexp.MustCompile(`(?i)^\\\\(?:wsl\$|wsl\.localhost)\\[^\\]+(\\.*)?$`)
	nodeVersion = regexp.MustCompile(`v(\d+)\.(\d+)\.\d+`)
)

// WslRunner 在 WSL 里跑。参数逐个传给 bash，不拼进脚本；登录且交互的 shell 才读得到 nvm 之类设的 PATH。
// wslenv 是现有的 WSLENV。
func WslRunner(cli string, run CaptureFunc, wslenv string) *Runner {
	inWsl := func(script string, rest ...string) []string {
		return append([]string{"--exec", "bash", "-lic", script}, rest...)
	}
	missing := func() error {
		return &LocalError{T("要先装好 WSL"), T("Windows 上，本机的 TNA 在 WSL 里运行。以管理员身份打开终端，运行 wsl --install，重启后再试。"), true}
	}
	toLinux := func(path string) (string, error) {
		if share := wslShare.FindStringSubmatch(path); share != nil {
			rest := share[1]
			if rest == "" {
				rest = `\`
			}
			return strings.ReplaceAll(rest, `\`, "/"), nil
		}
		out := run("wsl.exe", []string{"--exec", "wslpath", "-a", "-u", path}, nil, nil)
		if out.Code != 0 {
			return "", missing()
		}
		return strings.TrimSpace(out.Stdout), nil
	}
	runner := &Runner{Command: "wsl.exe", Args: []string{}, Env: map[string]string{}, Path: toLinux}
	runner.Check = func() error {
		found := run("wsl.exe", inWsl("node --version 2>/dev/null || true"), nil, nil)
		if found.Code != 0 {
			return missing()
		}
		version := nodeVersion.FindStringSubmatch(found.Stdout)
		major, minor, shown := 0, 0, T("没有")
		if version != nil {
			major, _ = strconv.Atoi(version[1])
			minor, _ = strconv.Atoi(version[2])
			shown = version[0]
		}
		if major < minNode[0] || (major == minNode[0] && minor < minNode[1]) {
			return &LocalError{T("WSL 里要有 Node.js 22.19 或更新的版本"), T("在 WSL 里装好 Node.js、git 和你用的 agent，再试一次。现在是：{0}", shown), true}
		}
		linux, err := toLinux(cli)
		if err != nil {
			return err
		}
		runner.Args = inWsl(`exec node `+nodeFlag+` "$0" "$@"`, linux)
		pass := []string{}
		if wslenv != "" {
			pass = append(pass, wslenv)
		}
		runner.Env = map[string]string{"WSLENV": strings.Join(append(pass, "TNA_BACKGROUND", "TNA_LANG", "TNA_HOME/p"), ":")}
		return nil
	}
	return runner
}

var (
	bashNoise = regexp.MustCompile(`^bash: (cannot set terminal process group|no job control)`)
	ansi      = regexp.MustCompile(`\x1b\[[0-9;]*m`)
	anyURL    = regexp.MustCompile(`https?://`)
	linkURL   = regexp.MustCompile(`https?://\S+`)
)

// clean 去掉交互式 bash 没有终端时必有的两句和颜色码，它们不是给人看的。
func clean(text string) string {
	var keep []string
	for _, line := range strings.Split(text, "\n") {
		if !bashNoise.MatchString(line) {
			keep = append(keep, line)
		}
	}
	return strings.TrimSpace(ansi.ReplaceAllString(strings.Join(keep, "\n"), ""))
}

func firstOf(texts ...string) string {
	for _, text := range texts {
		if text != "" {
			return text
		}
	}
	return ""
}

// LocalState 是 `tna status --json` 里本机那一份。
type LocalState struct {
	Running    bool   `json:"running"`
	Configured bool   `json:"configured"`
	Version    string `json:"version"`
}

// Run 是启动好的服务：Link 带着一次性的登录信息；Outdated 不为空表示后台跑着的是别的版本。
type Run struct{ Link, Outdated string }

// LocalServer 管本机这份 TNA 的起停。
type LocalServer struct {
	runner  *Runner
	env     map[string]string
	version string
	capture CaptureFunc
	// OnLog 收到服务端的每一行输出
	OnLog func(line string)
	// OnCrash 在自己启动的服务意外退出时叫
	OnCrash func(code int)

	checkOnce sync.Mutex
	checked   bool

	// starting 让「看一眼在不在跑，不在就启动」一次只有一个人做：
	// 睡醒重试、掉线重连、页面说登出了可能同时来，各启动一份的话后一份会顶掉前一份的记录
	starting sync.Mutex

	mu       sync.Mutex
	child    *exec.Cmd
	exited   chan struct{}
	tail     []string
	stopping bool
	// left：应用要走了（Close）。从此不再启动、不再改配置
	left bool
}

// NewLocalServer：version 是应用自带的那份的版本。
func NewLocalServer(runner *Runner, env map[string]string, version string) *LocalServer {
	return &LocalServer{runner: runner, env: env, version: version, capture: Capture, OnLog: func(string) {}, OnCrash: func(int) {}}
}

// Close 是应用要走了：停掉自己启动的那一份，从此不再启动、不再改配置。
// 光停不记的话，「看过不在跑」和「启动起来」之间走掉会留下一份没人管的服务（spawn 里和这里用同一把锁）。
func (l *LocalServer) Close() {
	l.mu.Lock()
	l.left = true
	l.mu.Unlock()
	if l.Owned() {
		l.Stop()
	}
}

// gone：应用要走了之后，启动、重启、登记仓库都不做。
func (l *LocalServer) gone() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.left {
		return &LocalError{Message: T("应用正在退出")}
	}
	return nil
}

// Quiet 说本机确实没有服务在跑，不管是谁启动的。问不出来算在跑：拿不准就不动它用着的文件。
func (l *LocalServer) Quiet() bool {
	state, err := l.Status()
	return err == nil && !state.Running
}

// Owned 说服务是不是这个应用启动的：不是就不替人停。
func (l *LocalServer) Owned() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.child != nil
}

// Log 是服务端最近的输出。
func (l *LocalServer) Log() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Join(l.tail, "\n")
}

func (l *LocalServer) fullEnv(extra ...string) map[string]string {
	env := map[string]string{}
	for name, value := range l.env {
		env[name] = value
	}
	for name, value := range l.runner.Env {
		env[name] = value
	}
	for i := 0; i+1 < len(extra); i += 2 {
		env[extra[i]] = extra[i+1]
	}
	return env
}

func (l *LocalServer) tna(input *string, args ...string) (Output, error) {
	l.checkOnce.Lock()
	if !l.checked {
		if err := l.runner.Check(); err != nil {
			l.checkOnce.Unlock()
			return Output{}, err
		}
		l.checked = true
	}
	l.checkOnce.Unlock()
	return l.capture(l.runner.Command, append(append([]string{}, l.runner.Args...), args...), l.fullEnv(), input), nil
}

func (l *LocalServer) Status() (LocalState, error) {
	out, err := l.tna(nil, "status", "--json")
	if err != nil {
		return LocalState{}, err
	}
	// 只看本机这份：命令行可能正登录在团队服务器上
	var parsed struct {
		Local *LocalState `json:"local"`
	}
	at := strings.Index(out.Stdout, "{")
	if at < 0 || json.Unmarshal([]byte(out.Stdout[at:]), &parsed) != nil || parsed.Local == nil {
		return LocalState{}, &LocalError{Message: T("TNA 没有启动成功"), Detail: firstOf(clean(firstOf(out.Stderr, out.Stdout)), T("没有输出"))}
	}
	return *parsed.Local, nil
}

// Add 登记一个仓库；第一次会顺便找出本机的 agent 并生成配置。
func (l *LocalServer) Add(dir string) error {
	if err := l.gone(); err != nil {
		return err
	}
	path, err := l.runner.Path(dir)
	if err != nil {
		return err
	}
	out, err := l.tna(nil, "add", path)
	if err != nil {
		return err
	}
	if out.Code != 0 {
		return &LocalError{Message: T("没有添加成功"), Detail: firstOf(clean(out.Stderr), clean(out.Stdout))}
	}
	return nil
}

// Key 给自带的 pi 存一把模型密钥；存之前会真的用它问一句。
func (l *LocalServer) Key(provider, secret string) error {
	input := secret + "\n"
	out, err := l.tna(&input, "key", provider, "--token", "-")
	if err != nil {
		return err
	}
	if out.Code != 0 {
		return &LocalError{Message: T("密钥没有存"), Detail: firstOf(clean(out.Stderr), clean(out.Stdout))}
	}
	return nil
}

func (l *LocalServer) link() (string, error) {
	out, err := l.tna(nil, "link")
	if err != nil {
		return "", err
	}
	link := linkURL.FindString(out.Stdout)
	if out.Code != 0 || link == "" {
		return "", &LocalError{Message: T("TNA 没有启动成功"), Detail: firstOf(clean(out.Stderr), l.Log())}
	}
	return link, nil
}

// Start 返回启动好的服务；还没有配置时返回 nil, nil。
func (l *LocalServer) Start() (*Run, error) {
	l.starting.Lock()
	defer l.starting.Unlock()
	if err := l.gone(); err != nil {
		return nil, err
	}
	state, err := l.Status()
	if err != nil {
		return nil, err
	}
	if state.Running {
		link, err := l.link()
		if err != nil {
			return nil, err
		}
		run := &Run{Link: link}
		if state.Version != "" && state.Version != l.version {
			run.Outdated = state.Version
		}
		return run, nil
	}
	if !state.Configured {
		return nil, nil
	}
	if err := l.spawn(); err != nil {
		return nil, err
	}
	link, err := l.link()
	if err != nil {
		return nil, err
	}
	return &Run{Link: link}, nil
}

// Restart 让新配置生效。别处启动的那个仍留在后台，不变成跟着应用退出。
func (l *LocalServer) Restart() (*Run, error) {
	if err := l.gone(); err != nil {
		return nil, err
	}
	if l.Owned() {
		l.Stop()
	} else {
		out, err := l.tna(nil, "restart")
		if err != nil {
			return nil, err
		}
		if out.Code != 0 {
			return nil, &LocalError{Message: T("TNA 没有启动成功"), Detail: firstOf(clean(out.Stderr), clean(out.Stdout))}
		}
	}
	return l.Start()
}

func (l *LocalServer) spawn() error {
	cmd := exec.Command(l.runner.Command, append(append([]string{}, l.runner.Args...), "start", "--no-open")...)
	cmd.Env = EnvList(l.fullEnv("TNA_BACKGROUND", "1"))
	// 服务端退了、它启动的 agent 还捏着输出管道时，不跟着一直等
	cmd.WaitDelay = 2 * time.Second
	hide(cmd)
	reader, writer := io.Pipe()
	cmd.Stdout, cmd.Stderr = writer, writer
	exited := make(chan struct{})
	ready := make(chan struct{})
	failed := func() error {
		return &LocalError{Message: T("TNA 没有启动成功"), Detail: firstOf(clean(l.Log()), T("没有输出"))}
	}
	// 「还没走」和「登记上这个进程」在同一把锁里：Close 要么看得到它（把它停掉），要么它根本不启动
	l.mu.Lock()
	if l.left {
		l.mu.Unlock()
		return &LocalError{Message: T("应用正在退出")}
	}
	l.stopping = false
	l.tail = nil
	if err := cmd.Start(); err != nil {
		l.tail = append(l.tail, err.Error())
		l.mu.Unlock()
		return failed()
	}
	l.child, l.exited = cmd, exited
	l.mu.Unlock()
	go func() {
		isReady := false
		lines := bufio.NewReaderSize(reader, 64*1024)
		for {
			raw, err := lines.ReadBytes('\n')
			if line := strings.TrimRight(Decode(raw), "\r\n"); line != "" {
				l.mu.Lock()
				if len(l.tail) >= 200 {
					l.tail = l.tail[len(l.tail)-199:]
				}
				l.tail = append(l.tail, line)
				l.mu.Unlock()
				l.OnLog(line)
				if !isReady && anyURL.MatchString(line) {
					isReady = true
					close(ready)
				}
			}
			if err != nil {
				return
			}
		}
	}()
	go func() {
		err := cmd.Wait()
		_ = writer.Close()
		l.mu.Lock()
		if l.child == cmd {
			l.child = nil
		}
		stopping := l.stopping
		l.mu.Unlock()
		close(exited)
		select {
		case <-ready:
			if !stopping {
				code := 0
				var exit *exec.ExitError
				if errors.As(err, &exit) {
					code = exit.ExitCode()
				}
				l.OnCrash(code)
			}
		default:
		}
	}()
	select {
	case <-ready:
		return nil
	case <-exited:
		// 最后几行可能还在路上
		select {
		case <-ready:
			return nil
		case <-time.After(200 * time.Millisecond):
		}
		return failed()
	case <-time.After(readyWithin):
		l.mu.Lock()
		l.stopping = true
		l.mu.Unlock()
		_ = cmd.Process.Kill()
		<-exited
		return failed()
	}
}

// Stop 按命令行的方式停：服务端收尾完再退，没做完的任务下次接着做。
func (l *LocalServer) Stop() {
	l.mu.Lock()
	l.stopping = true
	child, exited := l.child, l.exited
	l.mu.Unlock()
	_, _ = l.tna(nil, "stop")
	if child == nil {
		return
	}
	select {
	case <-exited:
	case <-time.After(5 * time.Second):
		_ = child.Process.Kill()
		<-exited
	}
}
