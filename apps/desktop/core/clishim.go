package core

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const shimMark = "# installed by the TNA desktop app"

// Shim 是装好的 tna 命令在哪。
type Shim struct {
	File, Dir string
	OnPath    bool
}

// InstallCli 把应用自带的 tna 命令放进 ~/.local/bin，终端里也能用，不必另装 Node。
// node 是应用自带的运行时，cli 是自带的命令行入口。
func InstallCli(home, node, cli, path string) (Shim, error) {
	dir := filepath.Join(home, ".local/bin")
	file := filepath.Join(dir, "tna")
	// 人自己用 npm 装的不动它
	if old, err := os.ReadFile(file); err == nil && !strings.Contains(string(old), shimMark) {
		return Shim{}, errors.New(T("{0} 已经存在，而且不是这个应用装的", file))
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return Shim{}, err
	}
	// 旧的可能是个指到别处的链接：换掉它，不顺着写过去
	_ = os.Remove(file)
	script := "#!/bin/sh\n" + shimMark + "\nexec " + Quote(node) + " --disable-warning=ExperimentalWarning " + Quote(cli) + ` "$@"` + "\n"
	if err := os.WriteFile(file, []byte(script), 0o755); err != nil {
		return Shim{}, err
	}
	if err := os.Chmod(file, 0o755); err != nil {
		return Shim{}, err
	}
	return Shim{File: file, Dir: dir, OnPath: slices.Contains(filepath.SplitList(path), dir)}, nil
}
