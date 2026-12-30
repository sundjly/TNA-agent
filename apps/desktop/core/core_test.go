package core

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf16"
)

// 测试程序自己也认 PrintEnvFlag：登录 shell 那条测试拿它当「应用」再跑一遍。
func TestMain(m *testing.M) {
	if slices.Contains(os.Args, PrintEnvFlag) {
		PrintEnv(os.Stdout)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func posix(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("要 POSIX shell")
	}
}

func write(t *testing.T, file, text string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(text), mode); err != nil {
		t.Fatal(err)
	}
}

func TestSettingsSurviveBadFilesAndKeepUnknownKeys(t *testing.T) {
	file := filepath.Join(t.TempDir(), "sub/settings.json")
	first := OpenSettings(file)
	if got := first.Get(); len(got.Servers) != 0 || !got.KeepAwake || got.LocalUsed {
		t.Fatalf("默认值不对：%+v", got)
	}
	first.Update(func(d *Data) {
		d.Servers = []Server{{ID: "a", URL: "https://a.com", Name: "A", URLs: []string{"relay:x"}}}
		d.Last = "a"
		d.KeepAwake = false
	})
	again := OpenSettings(file).Get()
	if again.Servers[0].Name != "A" || again.Last != "a" || again.KeepAwake || again.Servers[0].URLs[0] != "relay:x" {
		t.Fatalf("写了读不回：%+v", again)
	}
	if info, _ := os.Stat(file); runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("设置文件别人不该读得到：%v", info.Mode())
	}
	// 拿到的是副本，改它不影响存着的
	got := first.Get()
	got.Servers[0].Name = "改了"
	if first.Get().Servers[0].Name != "A" {
		t.Fatal("Get 应返回副本")
	}
	// 旧版本记的窗口位置、以后才有的键都原样留着
	write(t, file, `{"servers":[{"id":"x","url":"not a url"},null,{"id":"b","url":"https://b.com"},{"id":"local"}],"bounds":{"b":{"x":1}},"keepAwake":"坏类型","future":[1,2]}`, 0o600)
	opened := OpenSettings(file)
	ids := []string{}
	for _, s := range opened.Get().Servers {
		ids = append(ids, s.ID)
	}
	if !reflect.DeepEqual(ids, []string{"b", "local"}) || !opened.Get().KeepAwake {
		t.Fatalf("坏条目应被丢掉：%v", ids)
	}
	opened.Update(func(d *Data) { d.LocalUsed = true })
	raw, _ := os.ReadFile(file)
	for _, want := range []string{`"bounds"`, `"future"`, `"localUsed": true`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("写回去丢了 %s：%s", want, raw)
		}
	}
	write(t, file, "{", 0o600)
	if len(OpenSettings(file).Get().Servers) != 0 {
		t.Fatal("坏文件应从头来")
	}
}

func TestLoginShellEnv(t *testing.T) {
	posix(t)
	if got := ParseEnv(`hi` + "\n" + `__TNA_ENV__{"A":"1","SHLVL":"2","TERM_PROGRAM":"x","N":3}__TNA_ENV__bye`); !reflect.DeepEqual(got, map[string]string{"A": "1"}) {
		t.Fatalf("ParseEnv = %v", got)
	}
	if got := ParseEnv("什么都没有"); len(got) != 0 {
		t.Fatalf("ParseEnv = %v", got)
	}
	merged := MergeEnv(map[string]string{"PATH": "/usr/bin:/x", "A": "old"}, map[string]string{"PATH": "/nvm:/usr/bin", "A": "new", "B": "2"}, nil, ":")
	if !reflect.DeepEqual(merged, map[string]string{"PATH": "/nvm:/usr/bin:/x", "A": "old", "B": "2"}) {
		t.Fatalf("MergeEnv = %v", merged)
	}
	if _, err := os.Stat("/bin/bash"); err != nil {
		t.Skip("没有 bash")
	}
	home := t.TempDir()
	write(t, filepath.Join(home, ".bash_profile"), `echo 欢迎; export PATH="/from/profile:$PATH" FROM_PROFILE="有 空格"`+"\n", 0o644)
	self, _ := os.Executable()
	env := LoginEnv(self, map[string]string{"HOME": home, "SHELL": "/bin/bash", "PATH": "/usr/bin:/bin"}, "linux")
	if env["FROM_PROFILE"] != "有 空格" || strings.Split(env["PATH"], ":")[0] != "/from/profile" || !strings.Contains(env["PATH"], home+"/.local/bin") {
		t.Fatalf("没读到登录 shell 里设的：%v", env)
	}
	// shell 坏了也能启动
	if env := LoginEnv(self, map[string]string{"HOME": home, "SHELL": "/nonexistent", "PATH": "/usr/bin"}, "linux"); !strings.HasPrefix(env["PATH"], "/usr/bin") {
		t.Fatalf("shell 坏了：%v", env)
	}
	// 路径里有引号、空格也行
	odd := filepath.Join(t.TempDir(), "it's here")
	raw, _ := os.ReadFile(self)
	write(t, odd, string(raw), 0o755)
	if env := LoginEnv(odd, map[string]string{"HOME": home, "SHELL": "/bin/bash", "PATH": "/usr/bin:/bin"}, "linux"); env["FROM_PROFILE"] != "有 空格" {
		t.Fatalf("带引号的路径：%v", env)
	}
}

// fakeNode 是一个假的「自带运行时」：丢掉那个 Node 开关，拿 sh 跑后面的脚本。
func fakeNode(t *testing.T) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "node")
	write(t, file, "#!/bin/sh\nshift\nexec /bin/sh \"$@\"\n", 0o755)
	return file
}

func TestInstallCli(t *testing.T) {
	posix(t)
	home := t.TempDir()
	cli := filepath.Join(home, "it's.sh")
	write(t, cli, `echo "$@"`, 0o644)
	node := fakeNode(t)
	shim, err := InstallCli(home, node, cli, "/usr/bin:"+home+"/.local/bin")
	if err != nil || !shim.OnPath {
		t.Fatalf("%+v %v", shim, err)
	}
	if info, _ := os.Stat(shim.File); info.Mode()&0o100 == 0 {
		t.Fatal("装好的命令应可执行")
	}
	out, err := exec.Command(shim.File, "a b", "$c").Output()
	if err != nil || strings.TrimSpace(string(out)) != "a b $c" {
		t.Fatalf("装好的命令跑出来是 %q（%v）", out, err)
	}
	// 再装一次覆盖自己装的；不在 PATH 里要说
	if shim, err := InstallCli(home, node, cli, "/usr/bin"); err != nil || shim.OnPath {
		t.Fatalf("%+v %v", shim, err)
	}
	// 人自己装的不动
	write(t, shim.File, "#!/bin/sh\n# mine\n", 0o755)
	if _, err := InstallCli(home, node, cli, ""); err == nil {
		t.Fatal("别人装的不该被覆盖")
	}
	if raw, _ := os.ReadFile(shim.File); !strings.Contains(string(raw), "mine") {
		t.Fatal("别人装的被动了")
	}
	// 旧的是个链接时换掉链接，不顺着写到别处
	elsewhere := filepath.Join(home, "elsewhere")
	write(t, elsewhere, shimMark+"\n原来的", 0o644)
	_ = os.Remove(shim.File)
	if err := os.Symlink(elsewhere, shim.File); err != nil {
		t.Fatal(err)
	}
	if _, err := InstallCli(home, node, cli, ""); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(elsewhere); !strings.Contains(string(raw), "原来的") {
		t.Fatal("顺着链接写到别处去了")
	}
}

func TestKeyGoesThroughStdin(t *testing.T) {
	posix(t)
	cli := filepath.Join(t.TempDir(), "key.sh")
	write(t, cli, `read key
case "$*" in *"$key"*) exit 3;; esac
[ "$*" = "key openrouter --token -" ] || exit 3
[ "$key" = "sk-good-key" ] || { echo "Not saved: 401" >&2; exit 1; }
`, 0o644)
	local := NewLocalServer(NativeRunner(fakeNode(t), cli), EnvMap(os.Environ()), "1.0.0")
	if err := local.Key("openrouter", "sk-good-key"); err != nil {
		t.Fatal(err)
	}
	var le *LocalError
	if err := local.Key("openrouter", "sk-wrong-key"); !errors.As(err, &le) || !strings.Contains(le.Detail, "401") {
		t.Fatalf("没存成要把原因带回来：%v", err)
	}
}

// 一个假的 tna 命令行：状态记在文件里，start 打印地址后一直等到 stop。
const fakeTna = `dir="$TNA_FAKE"
case "$1" in
status)
	[ -f "$dir/slow" ] && sleep 0.5
	if [ -f "$dir/pid" ] && kill -0 "$(cat "$dir/pid")" 2>/dev/null; then running=true; else running=false; fi
	if [ -f "$dir/configured" ]; then configured=true; else configured=false; fi
	echo "noise before"
	echo "{\"server\":\"https://team.example\",\"local\":{\"running\":$running,\"configured\":$configured,\"version\":\"$(cat "$dir/version" 2>/dev/null)\"}}";;
add) [ -d "$2/.git" ] || { echo "Not a git repository: $2" >&2; exit 1; }; touch "$dir/configured"; echo "$2" >> "$dir/repos";;
link) echo "Open http://127.0.0.1:8789/tna/#login=abc";;
start)
	[ "$TNA_BACKGROUND" = 1 ] || exit 9
	[ -f "$dir/broken" ] && { echo "config is broken" >&2; exit 2; }
	echo started >> "$dir/starts"
	sleep 0.2
	echo $$ > "$dir/pid"; echo "TNA http://127.0.0.1:8789"
	trap 'rm -f "$dir/pid"; exit 0' TERM
	[ -f "$dir/crash" ] && { sleep 0.3; rm -f "$dir/pid"; exit 7; }
	while :; do sleep 0.1; done;;
stop) [ -f "$dir/pid" ] && kill "$(cat "$dir/pid")"; echo stopped;;
restart) echo restarted >> "$dir/restarts";;
esac
`

func TestLocalServerLifecycle(t *testing.T) {
	posix(t)
	dir := t.TempDir()
	cli := filepath.Join(dir, "tna.sh")
	write(t, cli, fakeTna, 0o644)
	env := EnvMap(os.Environ())
	env["TNA_FAKE"] = dir
	local := NewLocalServer(NativeRunner(fakeNode(t), cli), env, "1.0.0")
	var logs []string
	crashed := make(chan int, 1)
	local.OnLog = func(line string) { logs = append(logs, line) }
	local.OnCrash = func(code int) { crashed <- code }

	// 还没有配置：不启动
	if run, err := local.Start(); run != nil || err != nil {
		t.Fatalf("没配置时 Start = %v, %v", run, err)
	}
	var le *LocalError
	if err := local.Add(dir); !errors.As(err, &le) || !strings.Contains(le.Detail, "Not a git repository") {
		t.Fatalf("不是仓库要说清楚：%v", err)
	}
	repo := filepath.Join(dir, "shop")
	_ = os.MkdirAll(filepath.Join(repo, ".git"), 0o755)
	if err := local.Add(repo); err != nil {
		t.Fatal(err)
	}
	run, err := local.Start()
	if err != nil || run.Link != "http://127.0.0.1:8789/tna/#login=abc" || run.Outdated != "" || !local.Owned() {
		t.Fatalf("Start = %+v, %v", run, err)
	}
	if len(logs) == 0 || !strings.Contains(local.Log(), "http://127.0.0.1:8789") {
		t.Fatalf("没收到服务端的输出：%v", logs)
	}
	// 已经在跑：不再起一个；版本不一样要说
	write(t, filepath.Join(dir, "version"), "0.9.0", 0o644)
	if run, err := local.Start(); err != nil || run.Outdated != "0.9.0" {
		t.Fatalf("已在跑时 Start = %+v, %v", run, err)
	}
	// 自己起的：重启就是停了再起
	if run, err := local.Restart(); err != nil || run == nil || !local.Owned() {
		t.Fatalf("Restart = %+v, %v", run, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "restarts")); err == nil {
		t.Fatal("自己起的不该走 tna restart")
	}
	local.Stop()
	if local.Owned() {
		t.Fatal("停了之后不该还算自己的")
	}
	if _, err := os.Stat(filepath.Join(dir, "pid")); err == nil {
		t.Fatal("服务没停")
	}
	select {
	case code := <-crashed:
		t.Fatalf("自己停的不算意外退出（%d）", code)
	case <-time.After(100 * time.Millisecond):
	}

	// 意外退出要报
	write(t, filepath.Join(dir, "crash"), "", 0o644)
	if _, err := local.Start(); err != nil {
		t.Fatal(err)
	}
	select {
	case code := <-crashed:
		if code != 7 {
			t.Fatalf("退出码 %d", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("意外退出没报")
	}
	_ = os.Remove(filepath.Join(dir, "crash"))

	// 起不来：把输出带回来
	write(t, filepath.Join(dir, "broken"), "", 0o644)
	if _, err := local.Start(); !errors.As(err, &le) || !strings.Contains(le.Detail, "config is broken") {
		t.Fatalf("起不来要带上输出：%v", err)
	}
	if local.Owned() {
		t.Fatal("没起来不算自己的")
	}
}

// 别处（终端里）启动的那个：重启走 tna restart，退出时不替人停。
// 睡醒重试、掉线重连、页面说登出了可能同时叫 Start：只启动一份，大家拿到同一个结果。
func TestConcurrentStartsSpawnOnce(t *testing.T) {
	posix(t)
	dir := t.TempDir()
	cli := filepath.Join(dir, "tna.sh")
	write(t, cli, fakeTna, 0o644)
	write(t, filepath.Join(dir, "configured"), "", 0o644)
	env := EnvMap(os.Environ())
	env["TNA_FAKE"] = dir
	local := NewLocalServer(NativeRunner(fakeNode(t), cli), env, "1.0.0")
	defer local.Stop()
	var wg sync.WaitGroup
	for range 5 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if run, err := local.Start(); err != nil || run == nil || run.Link == "" {
				t.Errorf("Start = %+v, %v", run, err)
			}
		}()
	}
	wg.Wait()
	if raw, _ := os.ReadFile(filepath.Join(dir, "starts")); strings.Count(string(raw), "started") != 1 {
		t.Fatalf("启动了 %d 份", strings.Count(string(raw), "started"))
	}
}

// 应用要走的时候正好有一次启动在半路（看过了不在跑，还没启动起来）：不能在走了之后留下一份没人管的服务。
func TestLeavingDoesNotLeaveAServerBehind(t *testing.T) {
	posix(t)
	dir := t.TempDir()
	cli := filepath.Join(dir, "tna.sh")
	write(t, cli, fakeTna, 0o644)
	write(t, filepath.Join(dir, "configured"), "", 0o644)
	write(t, filepath.Join(dir, "slow"), "", 0o644)
	env := EnvMap(os.Environ())
	env["TNA_FAKE"] = dir
	local := NewLocalServer(NativeRunner(fakeNode(t), cli), env, "1.0.0")
	started := make(chan struct{})
	go func() {
		defer close(started)
		_, _ = local.Start()
	}()
	// Start 这时停在「看一眼在不在跑」上
	time.Sleep(150 * time.Millisecond)
	local.Close()
	<-started
	if raw, _ := os.ReadFile(filepath.Join(dir, "starts")); strings.Contains(string(raw), "started") {
		t.Fatal("应用都要走了，服务还是被启动了")
	}
	if local.Owned() {
		t.Fatal("走了之后还留着一份自己启动的服务")
	}
	// 走了之后再叫也不启动、不重启、不登记仓库
	if run, err := local.Start(); run != nil || err == nil {
		t.Fatalf("走了之后 Start = %+v, %v", run, err)
	}
	if run, err := local.Restart(); run != nil || err == nil {
		t.Fatalf("走了之后 Restart = %+v, %v", run, err)
	}
	repo := filepath.Join(dir, "shop")
	_ = os.MkdirAll(filepath.Join(repo, ".git"), 0o755)
	if err := local.Add(repo); err == nil {
		t.Fatal("走了之后还登记了仓库")
	}
	for _, left := range []string{"starts", "restarts", "repos"} {
		if _, err := os.Stat(filepath.Join(dir, left)); err == nil {
			t.Fatalf("走了之后还做了事：%s", left)
		}
	}
}

// 换应用的文件之前要知道本机确实没有服务在跑：终端里启动的那一份不归应用停，但它在跑就不能换。
func TestQuietMeansNoServerAtAll(t *testing.T) {
	posix(t)
	dir := t.TempDir()
	cli := filepath.Join(dir, "tna.sh")
	write(t, cli, fakeTna, 0o644)
	write(t, filepath.Join(dir, "configured"), "", 0o644)
	env := EnvMap(os.Environ())
	env["TNA_FAKE"] = dir
	local := NewLocalServer(NativeRunner(fakeNode(t), cli), env, "1.0.0")
	if !local.Quiet() {
		t.Fatal("没有服务在跑，却说有")
	}
	sleeper := exec.Command("sleep", "30")
	if err := sleeper.Start(); err != nil {
		t.Fatal(err)
	}
	defer sleeper.Process.Kill()
	write(t, filepath.Join(dir, "pid"), fmt.Sprint(sleeper.Process.Pid), 0o644)
	local.Close()
	if local.Owned() || !func() bool { s, _ := local.Status(); return s.Running }() {
		t.Fatal("别处启动的那一份不该被停掉")
	}
	if local.Quiet() {
		t.Fatal("别处启动的还在跑，却说没有")
	}
	// 问不出来：算在跑
	broken := NewLocalServer(NativeRunner(fakeNode(t), filepath.Join(dir, "missing.sh")), env, "1.0.0")
	if broken.Quiet() {
		t.Fatal("问不出来的时候不能当它没在跑")
	}
}

// 等服务起来的那一会儿应用要走：不接着等，把刚启动的那一份收掉。
func TestLeavingStopsAServerThatIsStillComingUp(t *testing.T) {
	posix(t)
	dir := t.TempDir()
	cli := filepath.Join(dir, "tna.sh")
	// 这一份永远说不出自己的地址
	write(t, cli, `[ "$1" = start ] && { echo started >> "$TNA_FAKE/starts"; echo $$ > "$TNA_FAKE/pid"; while :; do sleep 0.1; done; }
`+fakeTna, 0o644)
	write(t, filepath.Join(dir, "configured"), "", 0o644)
	env := EnvMap(os.Environ())
	env["TNA_FAKE"] = dir
	local := NewLocalServer(NativeRunner(fakeNode(t), cli), env, "1.0.0")
	started := make(chan struct{})
	go func() {
		defer close(started)
		_, _ = local.Start()
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !local.Owned() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	began := time.Now()
	local.Close()
	<-started
	if took := time.Since(began); took > 3*time.Second {
		t.Fatalf("走的时候等了 %v", took)
	}
	if local.Owned() {
		t.Fatal("走了之后还留着一份自己启动的服务")
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "pid"))
	if pid := strings.TrimSpace(string(raw)); pid == "" || exec.Command("kill", "-0", pid).Run() == nil {
		t.Fatalf("刚启动的那一份（%s）还在跑", pid)
	}
}

func TestLocalServerStartedElsewhere(t *testing.T) {
	posix(t)
	dir := t.TempDir()
	cli := filepath.Join(dir, "tna.sh")
	write(t, cli, fakeTna, 0o644)
	write(t, filepath.Join(dir, "configured"), "", 0o644)
	sleeper := exec.Command("sleep", "30")
	if err := sleeper.Start(); err != nil {
		t.Fatal(err)
	}
	defer sleeper.Process.Kill()
	write(t, filepath.Join(dir, "pid"), fmt.Sprint(sleeper.Process.Pid), 0o644)
	env := EnvMap(os.Environ())
	env["TNA_FAKE"] = dir
	local := NewLocalServer(NativeRunner(fakeNode(t), cli), env, "1.0.0")
	if run, err := local.Restart(); err != nil || run == nil || local.Owned() {
		t.Fatalf("Restart = %+v, %v", run, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "restarts")); err != nil {
		t.Fatal("别处启动的应走 tna restart")
	}
}

func TestStartTimesOut(t *testing.T) {
	posix(t)
	dir := t.TempDir()
	cli := filepath.Join(dir, "tna.sh")
	write(t, cli, `case "$1" in status) echo '{"local":{"running":false,"configured":true}}';; start) echo "still thinking"; exec sleep 30;; esac`, 0o644)
	old := readyWithin
	readyWithin = 300 * time.Millisecond
	defer func() { readyWithin = old }()
	local := NewLocalServer(NativeRunner(fakeNode(t), cli), EnvMap(os.Environ()), "1.0.0")
	started := time.Now()
	var le *LocalError
	if _, err := local.Start(); !errors.As(err, &le) || !strings.Contains(le.Detail, "still thinking") {
		t.Fatalf("一直不好应放弃并带上输出：%v", err)
	}
	if time.Since(started) > 5*time.Second || local.Owned() {
		t.Fatal("放弃之后进程应已被收掉")
	}
}

func TestWslRunner(t *testing.T) {
	SetLocale("en")
	var calls [][]string
	fake := func(version *string) CaptureFunc {
		return func(_ string, args []string, _ map[string]string, _ *string) Output {
			calls = append(calls, args)
			if slices.Contains(args, "wslpath") {
				return Output{Stdout: "/mnt/c/Program Files/TNA/cli.js\n"}
			}
			if version == nil {
				return Output{Code: 1}
			}
			return Output{Stdout: "Welcome\n" + *version + "\n"}
		}
	}
	v := func(s string) *string { return &s }
	var le *LocalError
	if err := WslRunner(`C:\cli.js`, fake(nil), "").Check(); !errors.As(err, &le) || le.Message != "WSL is required" || !le.Setup {
		t.Fatalf("没有 WSL：%v", err)
	}
	if err := WslRunner(`C:\cli.js`, fake(v("v20.1.0")), "").Check(); !errors.As(err, &le) || !strings.Contains(le.Message, "22.19") || !strings.Contains(le.Detail, "v20.1.0") {
		t.Fatalf("Node 太旧：%v", err)
	}
	if err := WslRunner(`C:\cli.js`, fake(v("")), "").Check(); !errors.As(err, &le) || !strings.Contains(le.Detail, "none") {
		t.Fatalf("没有 Node：%v", err)
	}
	runner := WslRunner(`C:\Program Files\TNA\cli.js`, fake(v("v24.0.0")), "FOO/p")
	if err := runner.Check(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(runner.Args[:3], []string{"--exec", "bash", "-lic"}) || runner.Args[len(runner.Args)-1] != "/mnt/c/Program Files/TNA/cli.js" {
		t.Fatalf("参数：%v", runner.Args)
	}
	// 路径是单独的一个参数，不拼进脚本
	if strings.Contains(runner.Args[3], "Program Files") {
		t.Fatalf("路径进了脚本：%q", runner.Args[3])
	}
	if runner.Env["WSLENV"] != "FOO/p:TNA_BACKGROUND:TNA_LANG:TNA_HOME/p" {
		t.Fatalf("WSLENV = %q", runner.Env["WSLENV"])
	}
	if got, _ := runner.Path(`\\wsl$\Ubuntu\home\me\shop`); got != "/home/me/shop" {
		t.Fatalf("wsl$ 路径：%q", got)
	}
	if got, _ := runner.Path(`\\wsl.localhost\Ubuntu`); got != "/" {
		t.Fatalf("wsl.localhost 路径：%q", got)
	}
	units := utf16.Encode([]rune("需要安装"))
	raw := make([]byte, 0, len(units)*2)
	for _, u := range units {
		raw = append(raw, byte(u), byte(u>>8))
	}
	if Decode(raw) != "需要安装" || Decode([]byte("正常")) != "正常" {
		t.Fatal("UTF-16 没认出来")
	}
	if got := clean("bash: cannot set terminal process group (-1): Inappropriate ioctl\nbash: no job control in this shell\n\x1b[31mError: x\x1b[0m\n"); got != "Error: x" {
		t.Fatalf("clean = %q", got)
	}
}

func TestNewerOnlyCountsReleases(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want bool
	}{{"1.0.1", "1.0.0", true}, {"1.10.0", "1.9.9", true}, {"1.0.0", "1.0.0", false}, {"1.0.0-beta.1", "0.9.0", false}, {"1.0.0", "1.0.0-rc.1", true}, {"0.9.0", "1.0.0-rc.1", false}, {"1.0.0-rc.2", "1.0.0-rc.1", false}, {"", "1.0.0", false}} {
		if got := Newer(c.a, c.b); got != c.want {
			t.Errorf("Newer(%q, %q) = %v", c.a, c.b, got)
		}
	}
}

// 规则 T15：外壳的每一句文案都要有英文；表里也不留用不到的。
func TestEveryStringHasEnglishAndIsUsed(t *testing.T) {
	var source strings.Builder
	files, _ := filepath.Glob("../*.go")
	more, _ := filepath.Glob("*.go")
	files = append(append(files, more...), "../src/ui/welcome.js")
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") || strings.HasSuffix(file, "i18n.go") {
			continue
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		source.Write(raw)
		source.WriteByte('\n')
	}
	text := source.String()
	var used []string
	for _, pattern := range []string{`\bT\("([^"]+)"`, `\bt\("([^"]+)"`, `action\("\w+", "([^"]+)"`} {
		for _, m := range regexp.MustCompile(pattern).FindAllStringSubmatch(text, -1) {
			used = append(used, m[1])
		}
	}
	if len(used) < 60 {
		t.Fatalf("只找到 %d 处文案，查找的写法是不是变了", len(used))
	}
	for _, key := range used {
		if _, ok := en[key]; !ok {
			t.Errorf("没有英文：%s", key)
		}
	}
	for key, english := range en {
		if !strings.Contains(text, `"`+key+`"`) {
			t.Errorf("没用到：%s", key)
		}
		if english == "" || regexp.MustCompile(`\p{Han}`).MatchString(english) {
			t.Errorf("英文不对：%s → %q", key, english)
		}
	}
	SetLocale("en-US")
	if got := T("{0} 件事等你", 3); got != "3 waiting for you" {
		t.Fatalf("en: %q", got)
	}
	if Strings()["连接"] != "Connect" {
		t.Fatal("Strings 应是当前语言")
	}
	SetLocale("zh-Hans-CN")
	if got := T("{0} 件事等你", 3); got != "3 件事等你" {
		t.Fatalf("zh: %q", got)
	}
	SetLocale("en")
}
