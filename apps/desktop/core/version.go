package core

import (
	"regexp"
	"strconv"
	"strings"
)

var plain = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)$`)

func triple(v string) ([3]int, bool) {
	var out [3]int
	m := plain.FindStringSubmatch(v)
	if m == nil {
		return out, false
	}
	for i := range out {
		out[i], _ = strconv.Atoi(m[i+1])
	}
	return out, true
}

// Newer 说 a 是不是比 b 新。预发布版不当作更新；装着 1.0.0-rc.1 时，1.0.0 算更新。
func Newer(a, b string) bool {
	base, _, pre := strings.Cut(b, "-")
	x, ok := triple(a)
	y, ok2 := triple(base)
	if !ok || !ok2 {
		return false
	}
	for i := range x {
		if x[i] != y[i] {
			return x[i] > y[i]
		}
	}
	return pre
}
