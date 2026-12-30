// Package links 判断地址与链接：配对链接、tna:// 深链、哪些页面能留在窗口里。都是纯函数。
//
// 手机端用的是 ../src/links.js，两份必须给出一样的答案：同一批用例在 ../test/links-vectors.json，
// 两边的测试都读它。改一边就要改另一边。
package links

import (
	"errors"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"golang.org/x/net/idna"
)

// ErrInsecure 表示给的全是公网上的明文地址。
var ErrInsecure = errors.New("insecure")

func v4(host string) ([4]int, bool) {
	var out [4]int
	parts := strings.Split(host, ".")
	if len(parts) != 4 {
		return out, false
	}
	for i, p := range parts {
		// 前面带 0 的一段浏览器当八进制读（010 是 8）：不认，免得这边和页面实际连的不是一个地址
		if len(p) < 1 || len(p) > 3 || (len(p) > 1 && p[0] == '0') {
			return out, false
		}
		for _, c := range p {
			if c < '0' || c > '9' {
				return out, false
			}
		}
		n, _ := strconv.Atoi(p)
		if n > 255 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

var (
	ula       = regexp.MustCompile(`^f[cd]`)
	linkLocal = regexp.MustCompile(`^fe[89ab]`)
	homeName  = regexp.MustCompile(`^[a-z0-9-]+(\.local|(\.[a-z0-9-]+)+\.ts\.net)?$`)
)

// PrivateHost 说一个主机名是不是自己网络里的：回环、内网、Tailscale、.local 与单段主机名。只有这些才允许明文 http。
func PrivateHost(hostname string) bool {
	host := strings.ToLower(hostname)
	host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	if ip, ok := v4(host); ok {
		a, b := ip[0], ip[1]
		return a == 10 || a == 127 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168) || (a == 100 && b >= 64 && b <= 127) || (a == 169 && b == 254)
	}
	if strings.Contains(host, ":") {
		return host == "::1" || ula.MatchString(host) || linkLocal.MatchString(host)
	}
	return homeName.MatchString(host)
}

// web 是一个 http(s) 地址里用得到的几样，写法和浏览器规范化之后的一样。
type web struct {
	scheme, hostname, port, path, fragment string
	query                                  string
}

func (w web) host() string {
	if w.port == "" {
		return w.hostname
	}
	return w.hostname + ":" + w.port
}
func (w web) origin() string { return w.scheme + "://" + w.host() }

var (
	numeric   = regexp.MustCompile(`^(\d+|0[xX][0-9a-fA-F]*)$`)
	hostLabel = regexp.MustCompile(`^[a-z0-9_-]+$`)
)

// hostnames 照浏览器的办法把主机名化成 ASCII：和查 DNS 用的那一套一样，只是不要求每一段只有字母、数字和连字符。
// 内网里带下划线的名字（my_host.corp）浏览器认，这里也认；别的符号由 hostLabel 挡。
var hostnames = idna.New(idna.MapForLookup(), idna.BidiRule(), idna.StrictDomainName(false))

// normalHost 把主机名写成浏览器会写成的样子。浏览器肯接受但写法会被改掉的怪东西
// （十进制整数当 IP、十六进制、省略段）这里一律不认：宁可说看不懂，也不让两边对同一个地址的理解不一样。
func normalHost(host string) (string, bool) {
	if strings.HasPrefix(host, "[") {
		if !strings.HasSuffix(host, "]") {
			return "", false
		}
		addr, err := netip.ParseAddr(host[1 : len(host)-1])
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return "", false
		}
		if addr.Is4In6() {
			// 浏览器写成 [::ffff:7f00:1]，这里不值得跟
			return "", false
		}
		return "[" + addr.String() + "]", true
	}
	if host == "" {
		return "", false
	}
	for _, c := range host {
		if c <= ' ' || c == 0x7f || strings.ContainsRune(`%#/:<>?@[\]^|`, c) {
			return "", false
		}
	}
	ascii, err := hostnames.ToASCII(host)
	if err != nil {
		return "", false
	}
	ascii = strings.ToLower(ascii)
	labels := strings.Split(strings.TrimSuffix(ascii, "."), ".")
	for _, label := range labels {
		if !hostLabel.MatchString(label) {
			return "", false
		}
	}
	if numeric.MatchString(labels[len(labels)-1]) {
		ip, ok := v4(ascii)
		if !ok {
			return "", false
		}
		return strconv.Itoa(ip[0]) + "." + strconv.Itoa(ip[1]) + "." + strconv.Itoa(ip[2]) + "." + strconv.Itoa(ip[3]), true
	}
	return ascii, true
}

// parseWeb 认 http(s) 地址，不带用户名密码的。
func parseWeb(text string) (web, bool) {
	var w web
	for _, c := range text {
		if c <= ' ' || c == 0x7f || c == '\\' {
			return w, false
		}
	}
	colon := strings.Index(text, "://")
	if colon < 0 {
		return w, false
	}
	w.scheme = strings.ToLower(text[:colon])
	if w.scheme != "http" && w.scheme != "https" {
		return w, false
	}
	rest := text[colon+3:]
	if at := strings.Index(rest, "#"); at >= 0 {
		rest, w.fragment = rest[:at], rest[at+1:]
	}
	if at := strings.Index(rest, "?"); at >= 0 {
		rest, w.query = rest[:at], rest[at+1:]
	}
	authority := rest
	w.path = "/"
	if at := strings.Index(rest, "/"); at >= 0 {
		authority, w.path = rest[:at], rest[at:]
	}
	if strings.Contains(authority, "@") {
		return w, false
	}
	host := authority
	if at := strings.LastIndex(authority, ":"); at >= 0 && !strings.HasSuffix(authority, "]") {
		host, w.port = authority[:at], authority[at+1:]
		if w.port != "" {
			n, err := strconv.Atoi(w.port)
			if err != nil || n < 0 || n > 65535 || strings.ContainsAny(w.port, "+-") {
				return w, false
			}
			w.port = strconv.Itoa(n)
		}
		if (w.scheme == "http" && w.port == "80") || (w.scheme == "https" && w.port == "443") {
			w.port = ""
		}
	}
	var ok bool
	w.hostname, ok = normalHost(host)
	return w, ok
}

// Origin 给出一个 http(s) 地址的源；别的协议、看不懂的都返回空。
func Origin(text string) string {
	if w, ok := parseWeb(text); ok {
		return w.origin()
	}
	return ""
}

var tunnelPattern = regexp.MustCompile(`^(relay|e2e):(https?://[^/#?@\s\p{Z}\p{C}]+)#([A-Za-z0-9_-]{43})$`)

// IsTunnel 认端到端加密的地址：`relay:` 经中转，`e2e:` 直接连电脑；# 后面是钥匙。
func IsTunnel(text string) bool { return tunnelPattern.MatchString(text) }

// TunnelKey 取出隧道地址里的钥匙；不是隧道地址就是空的。一台电脑的各个地址用的是同一把。
func TunnelKey(text string) string {
	if m := tunnelPattern.FindStringSubmatch(text); m != nil {
		return m[3]
	}
	return ""
}

// IsRelay 说这个地址是不是经中转的。
func IsRelay(text string) bool { return IsTunnel(text) && strings.HasPrefix(text, "relay:") }

// Shown 是给人看的写法：不带钥匙。
func Shown(text string) string {
	if m := tunnelPattern.FindStringSubmatch(text); m != nil {
		return m[2]
	}
	return text
}

// Tidy 去重；有了加密的走法，同一个地址的明文写法就不要了。
func Tidy(urls []string) []string {
	seen := map[string]bool{}
	var all []string
	for _, u := range urls {
		if !seen[u] {
			seen[u] = true
			all = append(all, u)
		}
	}
	out := []string{}
	for _, u := range all {
		keep := IsTunnel(u)
		if !keep {
			keep = true
			for _, o := range all {
				if strings.HasPrefix(o, "e2e:") && Shown(o) == u {
					keep = false
					break
				}
			}
		}
		if keep {
			out = append(out, u)
		}
	}
	return out
}

// params 按浏览器 URLSearchParams 的规矩拆：+ 是空格，坏掉的 % 原样留着。
type params [][2]string

func unescape(s string) string {
	s = strings.ReplaceAll(s, "+", " ")
	if !strings.Contains(s, "%") {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+3], 16, 8); err == nil && !strings.ContainsAny(s[i+1:i+3], "+-") {
				b.WriteByte(byte(n))
				i += 2
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return strings.ToValidUTF8(b.String(), "\uFFFD")
}

func parseParams(raw string) params {
	var out params
	for _, part := range strings.Split(raw, "&") {
		if part == "" {
			continue
		}
		name, value, _ := strings.Cut(part, "=")
		out = append(out, [2]string{unescape(name), unescape(value)})
	}
	return out
}
func (p params) get(name string) (string, bool) {
	for _, kv := range p {
		if kv[0] == name {
			return kv[1], true
		}
	}
	return "", false
}
func (p params) all(name string) []string {
	var out []string
	for _, kv := range p {
		if kv[0] == name {
			out = append(out, kv[1])
		}
	}
	return out
}

// formEscape 和 URLSearchParams 序列化时一样。
func formEscape(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == ' ':
			b.WriteByte('+')
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '*', c == '-', c == '.', c == '_':
			b.WriteByte(c)
		default:
			b.WriteString("%" + strings.ToUpper(strconv.FormatUint(uint64(c)+0x100, 16)[1:]))
		}
	}
	return b.String()
}

// custom 拆 tna: 链接：返回去哪（pair、open）和参数。
func custom(text string) (string, params, bool) {
	u, err := url.Parse(text)
	if err != nil || u.Scheme != "tna" {
		return "", nil, false
	}
	where := u.Host
	if where == "" {
		where = strings.TrimLeft(u.Path, "/")
		if u.Opaque != "" {
			where = strings.TrimLeft(u.Opaque, "/")
		}
	}
	return where, parseParams(u.RawQuery), true
}

// Target 是从一条链接里读出来的：去哪些地址、配对码、电脑的名字。
type Target struct {
	URLs []string `json:"urls"`
	Code string   `json:"code,omitempty"`
	Name string   `json:"name,omitempty"`
}

var (
	schemeLike = regexp.MustCompile(`(?i)^[a-z]+://`)
	keyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	codeOK     = regexp.MustCompile(`^[0-9A-Za-z-]{8,20}$`)
)

// ParseTarget 认三种写法：二维码里的 http(s) 链接、tna://pair、光一个地址。
// 看不懂返回 nil, nil；公网明文地址返回 ErrInsecure。
// 链接里有 k（钥匙）时，内网地址换成加密的走法；r 是中转，空着表示链接自己的域名就是中转。
func ParseTarget(input string) (*Target, error) {
	text := strings.TrimSpace(input)
	if text == "" {
		return nil, nil
	}
	var urls []string
	var code, name string
	if len(text) >= 4 && strings.EqualFold(text[:4], "tna:") {
		where, query, ok := custom(text)
		if !ok || where != "pair" {
			return nil, nil
		}
		urls = query.all("url")
		code, _ = query.get("code")
		name, _ = query.get("name")
	} else {
		// 只写了主机：内网默认 http，其余默认 https
		if !schemeLike.MatchString(text) {
			scheme := "https"
			if guess, ok := parseWeb("http://" + text); ok && PrivateHost(guess.hostname) {
				scheme = "http"
			}
			text = scheme + "://" + text
		}
		w, ok := parseWeb(text)
		if !ok {
			return nil, nil
		}
		query := parseParams(w.fragment)
		key, _ := query.get("k")
		if !keyPattern.MatchString(key) {
			key = ""
		}
		relay := ""
		if r, has := query.get("r"); key != "" && has {
			if r == "" {
				r = w.origin()
			}
			relay = Origin(r)
		}
		for _, u := range append([]string{w.origin()}, query.all("u")...) {
			if o := Origin(u); o != "" && o != relay {
				if key != "" && strings.HasPrefix(o, "http:") {
					o = "e2e:" + o + "#" + key
				}
				urls = append(urls, o)
			}
		}
		if relay != "" {
			urls = append(urls, "relay:"+relay+"#"+key)
		}
		code, _ = query.get("c")
		name, _ = query.get("n")
	}
	seen := map[string]bool{}
	var origins []string
	for _, u := range urls {
		o := u
		if !IsTunnel(u) {
			o = Origin(u)
		}
		if o != "" && !seen[o] {
			seen[o] = true
			origins = append(origins, o)
		}
	}
	if len(origins) > 6 {
		origins = origins[:6]
	}
	if len(origins) == 0 {
		return nil, nil
	}
	var safe []string
	for _, o := range origins {
		if IsTunnel(o) || strings.HasPrefix(o, "https:") {
			safe = append(safe, o)
		} else if w, ok := parseWeb(o); ok && PrivateHost(w.hostname) {
			safe = append(safe, o)
		}
	}
	if len(safe) == 0 {
		return nil, ErrInsecure
	}
	if !codeOK.MatchString(code) {
		code = ""
	}
	// 名字按字符截，和网页那边按 UTF-16 单位截只在表情符号上差一点
	if units := []rune(name); len(units) > 60 {
		name = string(units[:60])
	}
	return &Target{URLs: safe, Code: code, Name: name}, nil
}

var hundred = regexp.MustCompile(`^100\.`)

// Preferred 把走到哪都通的地址排前面：https 与 Tailscale 在前，出门就断的内网地址在后。中转最后：能直连就不绕路。
func Preferred(urls []string) []string {
	rank := func(text string) int {
		if IsRelay(text) {
			return 3
		}
		w, ok := parseWeb(Shown(text))
		switch {
		case !ok:
			return 2
		case w.scheme == "https":
			return 0
		case strings.HasSuffix(w.hostname, ".ts.net"), hundred.MatchString(w.hostname) && PrivateHost(w.hostname):
			return 1
		}
		return 2
	}
	out := append([]string{}, urls...)
	sort.SliceStable(out, func(i, j int) bool { return rank(out[i]) < rank(out[j]) })
	return out
}

// PairURL 把配对码放在 # 后面，不会进访问日志。
func PairURL(base, code, name string) string {
	out := base + "/pair#c=" + formEscape(code)
	if name != "" {
		out += "&n=" + formEscape(name)
	}
	return out
}

var pagePattern = regexp.MustCompile(`^#/[\w\-./%~]{0,300}$`)

// ParseOpen 认 tna://open?to=%23%2Freview%2Ftask_1，给出 #/review/task_1；别的返回空。
func ParseOpen(input string) string {
	// 协议名不分大小写：系统交过来的可能是 TNA://open
	if len(input) < 4 || !strings.EqualFold(input[:4], "tna:") {
		return ""
	}
	where, query, ok := custom(input)
	if !ok || where != "open" {
		return ""
	}
	to, has := query.get("to")
	if !has {
		to = "#/inbox"
	}
	if !pagePattern.MatchString(to) {
		return ""
	}
	return to
}

// Navigation 让窗口里只留这台服务器的页面。公司账号登录要跳去身份提供方再跳回来：
// 从本站 /auth/oidc/login 出发的那一程放行 https，回到本站就结束。
type Navigation struct {
	base string
	away bool
}

func NewNavigation(base string) *Navigation { return &Navigation{base: base} }

// OwnData 认这台服务器的页面自己造出来的数据：blob:<本站>/…。
// 页面的「导出」「保存」就是点一条这样的链接；它不通向别处，只会变成一次下载。
func (n *Navigation) OwnData(target string) bool {
	rest, ok := strings.CutPrefix(target, "blob:")
	return ok && n.base != "" && Origin(rest) == n.base
}

func (n *Navigation) Allow(target string) bool {
	w, ok := parseWeb(target)
	if !ok {
		return false
	}
	if w.origin() == n.base {
		n.away = w.path == "/auth/oidc/login"
		return true
	}
	return n.away && w.scheme == "https"
}
