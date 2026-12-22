package main

import (
	"bufio"
	"bytes"
	"crypto/md5"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"html"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"
	_ "modernc.org/sqlite"

	"qqfarm-export/internal/importer"
	"qqfarm-export/internal/macwx"
)

const exitNeedSudo = 42

type multiFlag []string

func (m *multiFlag) String() string { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error {
	v = strings.TrimSpace(v)
	if v != "" {
		*m = append(*m, v)
	}
	return nil
}

type groupInfo struct {
	Username   string
	NickName   string
	Remark     string
	MatchedBy  string
	TotalMsgs  int
	MatchedCnt int
}

type shareEntry struct {
	UID        string
	Query      string
	CreateTime int64
	LocalID    int64
	Seq        int64
	GroupName  string
}

type keyCacheFile struct {
	Version   int               `json:"version"`
	UpdatedAt string            `json:"updated_at"`
	Keys      []string          `json:"keys"`
	ByRel     map[string]string `json:"by_rel,omitempty"`
}

var (
	rePagePath = regexp.MustCompile(`(?is)<pagepath>(.*?)</pagepath>`)
	zstdMagic  = []byte{0x28, 0xb5, 0x2f, 0xfd}
)

func main() {
	var groups multiFlag
	flag.Var(&groups, "group", "微信群名（可重复指定多次，精确匹配群名称或群备注）")
	groupsFile := flag.String("groups-file", "", "群名配置文件路径（一行一个群名，忽略空行和 # 注释）")
	outPath := flag.String("out", "", "输出 .txt 文件路径（默认 ~/Downloads/qqfarm-share.txt）")
	days := flag.Int("days", 3, "只提取最近 N 天内的群消息（默认 3；传 0 表示不限制时间、提取全部历史）")
	cachePath := flag.String("keys-cache", "", "密钥缓存文件路径（默认 ~/.qqfarm-export/keys-cache.json）")
	noCache := flag.Bool("no-cache", false, "忽略本地密钥缓存，强制扫描微信进程内存")
	accountName := flag.String("account", "", "可选：指定微信账号目录名")
	verbose := flag.Bool("v", false, "输出详细扫描日志")
	flag.Parse()

	if *groupsFile != "" {
		list, err := readGroupsFile(*groupsFile)
		if err != nil {
			fmt.Fprintf(os.Stderr, "读取群名文件失败: %v\n", err)
			os.Exit(1)
		}
		groups = append(groups, list...)
	}
	targets := dedupStrings(groups)
	if len(targets) == 0 {
		fmt.Fprintln(os.Stderr, "请至少通过 -group 或 -groups-file 指定一个微信群名。")
		os.Exit(1)
	}

	var minCreateTime int64
	if *days > 0 {
		minCreateTime = time.Now().Unix() - int64(*days)*86400
	}

	home := macwx.UserHome()
	if *outPath == "" {
		*outPath = filepath.Join(home, "Downloads", "qqfarm-share.txt")
	}
	if *cachePath == "" {
		*cachePath = filepath.Join(home, ".qqfarm-export", "keys-cache.json")
	}

	accounts := macwx.DiscoverAccounts(home)
	if len(accounts) == 0 {
		fmt.Fprintln(os.Stderr, "未找到微信本地账号目录，请确认已登录 Mac 微信 4.x 且终端具有完全磁盘访问权限。")
		os.Exit(1)
	}
	acc, ok := macwx.PickAccount(accounts, *accountName)
	if !ok {
		fmt.Fprintf(os.Stderr, "未找到指定账号目录: %s\n", *accountName)
		os.Exit(1)
	}

	allDBs, err := importer.CollectDBFiles(acc.DBDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "扫描微信数据库目录失败: %v\n", err)
		os.Exit(1)
	}
	targetDBs := filterTargetDBs(allDBs)
	if len(targetDBs) == 0 {
		fmt.Fprintln(os.Stderr, "未找到 contact.db 或 message_*.db，请确认微信本地数据目录完整。")
		os.Exit(1)
	}

	matcher := importer.NewKeyMatcher(targetDBs)
	cachedKeys := []string(nil)
	if !*noCache {
		if kc, err := loadKeyCache(*cachePath); err == nil {
			cachedKeys = kc.allHexKeys()
			for _, kh := range cachedKeys {
				raw, err := hex.DecodeString(kh)
				if err != nil || len(raw) != importer.KeySize {
					continue
				}
				matcher.Offer(importer.KeyCandidate{Key: raw})
			}
		}
	}

	if matcher.Unresolved() == 0 {
		fmt.Printf("本地密钥缓存校验通过（%d 个目标库全部命中），跳过微信进程内存扫描。\n", len(targetDBs))
	} else {
		need := matcher.Unresolved()
		if os.Geteuid() != 0 {
			fmt.Fprintf(os.Stderr, "本地密钥缓存缺少或校验失败（待获取 %d/%d 个目标库密钥），需要 sudo 权限扫描微信进程内存。\n", need, len(targetDBs))
			os.Exit(exitNeedSudo)
		}

		pid, err := macwx.FindWeChatPID()
		if err != nil {
			fmt.Fprintf(os.Stderr, "未检测到运行中的微信进程: %v\n", err)
			os.Exit(1)
		}

		fmt.Printf("缓存待补齐 %d/%d 个目标库，正在扫描微信进程 (PID=%d) 内存密钥...\n", need, len(targetDBs), pid)
		scanned, summary, err := macwx.ScanProcessKeys(pid, acc.DBDir, *verbose)
		if err != nil {
			fmt.Fprintf(os.Stderr, "扫描内存密钥失败: %v\n", err)
			os.Exit(1)
		}
		if *verbose && summary != "" {
			fmt.Println(summary)
		}

		mergedHex := make(map[string]struct{}, len(cachedKeys)+len(scanned.Files))
		for _, kh := range cachedKeys {
			mergedHex[strings.ToLower(kh)] = struct{}{}
		}
		byRel := make(map[string]string, len(scanned.Files))
		for i, f := range scanned.Files {
			k := scanned.KeyAt(i)
			if len(k) != importer.KeySize {
				continue
			}
			kh := hex.EncodeToString(k)
			mergedHex[kh] = struct{}{}
			if isTargetRel(f.Rel) {
				byRel[f.Rel] = kh
			}
			matcher.Offer(importer.KeyCandidate{Key: k, Salt: f.Salt})
		}
		for i, f := range matcher.Files {
			if k := matcher.KeyAt(i); len(k) == importer.KeySize {
				kh := hex.EncodeToString(k)
				mergedHex[kh] = struct{}{}
				byRel[f.Rel] = kh
			}
		}

		if len(mergedHex) > 0 {
			if err := saveKeyCacheAtomic(*cachePath, mergedHex, byRel); err != nil {
				fmt.Fprintf(os.Stderr, "警告：保存密钥缓存失败: %v\n", err)
			} else {
				fmt.Printf("已更新本地密钥缓存（权限 0600）: %s\n", *cachePath)
			}
		}
		if rem := matcher.Unresolved(); rem > 0 {
			fmt.Fprintf(os.Stderr, "提示：仍有 %d/%d 个目标库未匹配到密钥，将基于已解密库继续导出。\n", rem, len(targetDBs))
		}
	}

	tmpDir, err := os.MkdirTemp("", "qqfarm-export-*")
	if err != nil {
		fmt.Fprintf(os.Stderr, "创建临时目录失败: %v\n", err)
		os.Exit(1)
	}
	defer os.RemoveAll(tmpDir)

	fmt.Printf("正在临时解密 %d 个目标数据库...\n", len(targetDBs))
	workers := runtime.NumCPU()
	if workers < 2 {
		workers = 2
	}
	nDec, _ := matcher.DecryptAllN(tmpDir, workers, nil)
	if nDec == 0 {
		fmt.Fprintln(os.Stderr, "未能解密任何目标数据库，请确认微信处于已登录状态。")
		os.Exit(1)
	}

	contactDB := filepath.Join(tmpDir, "contact", "contact.db")
	matchedGroups, missingTargets, err := findTargetGroups(contactDB, targets)
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取联系人库失败: %v\n", err)
		os.Exit(1)
	}
	if len(missingTargets) > 0 {
		fmt.Printf("未匹配到以下群名 (%d 个): %s\n", len(missingTargets), strings.Join(missingTargets, "、"))
	}
	if len(matchedGroups) == 0 {
		fmt.Fprintln(os.Stderr, "没有任何配置的群名匹配成功，已退出。")
		os.Exit(1)
	}

	msgDBs, err := filepath.Glob(filepath.Join(tmpDir, "message", "message_*.db"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "枚举消息库失败: %v\n", err)
		os.Exit(1)
	}
	sort.Strings(msgDBs)

	zdec, err := zstd.NewReader(nil)
	if err != nil {
		fmt.Fprintf(os.Stderr, "初始化解压器失败: %v\n", err)
		os.Exit(1)
	}
	defer zdec.Close()

	var allEntries []shareEntry
	var seq int64
	for _, dbPath := range msgDBs {
		entries, err := scanMessageDB(dbPath, matchedGroups, zdec, minCreateTime, &seq)
		if err != nil {
			if *verbose {
				fmt.Fprintf(os.Stderr, "跳过消息库 %s: %v\n", filepath.Base(dbPath), err)
			}
			continue
		}
		allEntries = append(allEntries, entries...)
	}

	// 同 uid 去重时按消息最新时间胜出：create_time DESC -> local_id DESC -> 扫描顺序 DESC
	sort.SliceStable(allEntries, func(i, j int) bool {
		if allEntries[i].CreateTime != allEntries[j].CreateTime {
			return allEntries[i].CreateTime > allEntries[j].CreateTime
		}
		if allEntries[i].LocalID != allEntries[j].LocalID {
			return allEntries[i].LocalID > allEntries[j].LocalID
		}
		return allEntries[i].Seq > allEntries[j].Seq
	})

	seenUID := make(map[string]struct{}, len(allEntries))
	var outLines []string
	for _, e := range allEntries {
		if _, dup := seenUID[e.UID]; dup {
			continue
		}
		seenUID[e.UID] = struct{}{}
		outLines = append(outLines, e.Query)
	}

	if err := os.MkdirAll(filepath.Dir(*outPath), 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "创建输出目录失败: %v\n", err)
		os.Exit(1)
	}
	var buf bytes.Buffer
	for _, line := range outLines {
		buf.WriteString(line)
		buf.WriteByte('\n')
	}
	if err := os.WriteFile(*outPath, buf.Bytes(), 0o600); err != nil {
		fmt.Fprintf(os.Stderr, "写入输出文件失败: %v\n", err)
		os.Exit(1)
	}
	if uid, gid := macwx.RealUID(); uid > 0 {
		_ = os.Chown(*outPath, uid, gid)
	}

	fmt.Println("========== 扫描汇总 ==========")
	if *days > 0 {
		fmt.Printf("时间范围：最近 %d 天内（自 %s 起）\n", *days, time.Unix(minCreateTime, 0).Format("2006-01-02 15:04:05"))
	} else {
		fmt.Println("时间范围：全部历史（-days 0）")
	}
	for _, g := range matchedGroups {
		fmt.Printf("- 群「%s」: 扫描 %d 条消息，命中 %d 张卡片\n", g.MatchedBy, g.TotalMsgs, g.MatchedCnt)
	}
	fmt.Printf("跨群按 uid 去重（保留最新发送链接）后共导出 %d 条，已写入: %s\n", len(outLines), *outPath)
}

func isTargetRel(rel string) bool {
	if rel == "contact/contact.db" {
		return true
	}
	return strings.HasPrefix(rel, "message/message_") && strings.HasSuffix(rel, ".db")
}

func filterTargetDBs(all []importer.DBFile) []importer.DBFile {
	var out []importer.DBFile
	for _, f := range all {
		if isTargetRel(f.Rel) {
			out = append(out, f)
		}
	}
	return out
}

func loadKeyCache(path string) (*keyCacheFile, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var kc keyCacheFile
	if err := json.Unmarshal(data, &kc); err != nil {
		return nil, err
	}
	return &kc, nil
}

func (kc *keyCacheFile) allHexKeys() []string {
	seen := make(map[string]struct{}, len(kc.Keys)+len(kc.ByRel))
	var out []string
	add := func(s string) {
		s = strings.ToLower(strings.TrimSpace(s))
		if len(s) != importer.KeySize*2 {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	for _, v := range kc.ByRel {
		add(v)
	}
	for _, k := range kc.Keys {
		add(k)
	}
	return out
}

func saveKeyCacheAtomic(path string, keySet map[string]struct{}, byRel map[string]string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(dir, 0o700)
	uid, gid := macwx.RealUID()
	if uid > 0 && os.Geteuid() == 0 {
		_ = os.Chown(dir, uid, gid)
	}

	keys := make([]string, 0, len(keySet))
	for k := range keySet {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	payload := keyCacheFile{
		Version:   1,
		UpdatedAt: time.Now().Format(time.RFC3339),
		Keys:      keys,
		ByRel:     byRel,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(dir, ".keys-cache-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmpName)
		}
	}()

	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if uid > 0 && os.Geteuid() == 0 {
		_ = os.Chown(tmpName, uid, gid)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	ok = true
	return nil
}

func readGroupsFile(path string) ([]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var res []string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		res = append(res, line)
	}
	return res, sc.Err()
}

func dedupStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	var out []string
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func findTargetGroups(contactDB string, targets []string) ([]*groupInfo, []string, error) {
	db, err := sql.Open("sqlite", contactDB+"?mode=ro")
	if err != nil {
		return nil, nil, err
	}
	defer db.Close()

	targetSet := make(map[string]struct{}, len(targets))
	for _, t := range targets {
		targetSet[t] = struct{}{}
	}

	rows, err := db.Query(`SELECT username, COALESCE(nick_name,''), COALESCE(remark,'') FROM contact WHERE username LIKE '%@chatroom'`)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	foundTargets := make(map[string]bool, len(targets))
	var matched []*groupInfo
	for rows.Next() {
		var uname, nick, remark string
		if err := rows.Scan(&uname, &nick, &remark); err != nil {
			continue
		}
		var hit string
		if _, ok := targetSet[nick]; ok {
			hit = nick
		} else if _, ok := targetSet[remark]; ok {
			hit = remark
		}
		if hit != "" {
			foundTargets[hit] = true
			matched = append(matched, &groupInfo{
				Username:  uname,
				NickName:  nick,
				Remark:    remark,
				MatchedBy: hit,
			})
		}
	}
	var missing []string
	for _, t := range targets {
		if !foundTargets[t] {
			missing = append(missing, t)
		}
	}
	return matched, missing, rows.Err()
}

func scanMessageDB(dbPath string, groups []*groupInfo, zdec *zstd.Decoder, minCreateTime int64, seq *int64) ([]shareEntry, error) {
	db, err := sql.Open("sqlite", dbPath+"?mode=ro")
	if err != nil {
		return nil, err
	}
	defer db.Close()

	var entries []shareEntry
	for _, g := range groups {
		sum := md5.Sum([]byte(g.Username))
		tbl := "Msg_" + hex.EncodeToString(sum[:])

		var exists string
		err := db.QueryRow(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`, tbl).Scan(&exists)
		if err != nil || exists == "" {
			continue
		}

		var rows *sql.Rows
		if minCreateTime > 0 {
			q := fmt.Sprintf(`SELECT local_id, local_type, create_time, message_content FROM "%s" WHERE create_time >= ?`, tbl)
			rows, err = db.Query(q, minCreateTime)
			if err != nil {
				q = fmt.Sprintf(`SELECT 0, local_type, create_time, message_content FROM "%s" WHERE create_time >= ?`, tbl)
				rows, err = db.Query(q, minCreateTime)
			}
		} else {
			q := fmt.Sprintf(`SELECT local_id, local_type, create_time, message_content FROM "%s"`, tbl)
			rows, err = db.Query(q)
			if err != nil {
				q = fmt.Sprintf(`SELECT 0, local_type, create_time, message_content FROM "%s"`, tbl)
				rows, err = db.Query(q)
			}
		}
		if err != nil {
			continue
		}
		for rows.Next() {
			var localID, localType, createTime int64
			var raw any
			if err := rows.Scan(&localID, &localType, &createTime, &raw); err != nil {
				continue
			}
			if minCreateTime > 0 && createTime < minCreateTime {
				continue
			}
			g.TotalMsgs++
			if (localType & 0xffffffff) != 49 {
				continue
			}
			text := decodeContent(raw, zdec)
			if text == "" || !strings.Contains(text, "QQ经典农场") {
				continue
			}
			uid, query, ok := extractFarmQuery(text)
			if !ok {
				continue
			}
			g.MatchedCnt++
			*seq++
			entries = append(entries, shareEntry{
				UID:        uid,
				Query:      query,
				CreateTime: createTime,
				LocalID:    localID,
				Seq:        *seq,
				GroupName:  g.MatchedBy,
			})
		}
		rows.Close()
	}
	return entries, nil
}

func decodeContent(raw any, zdec *zstd.Decoder) string {
	switch v := raw.(type) {
	case string:
		return v
	case []byte:
		if len(v) >= 4 && bytes.Equal(v[:4], zstdMagic) {
			if dec, err := zdec.DecodeAll(v, nil); err == nil {
				return string(dec)
			}
		}
		return string(v)
	default:
		return ""
	}
}

func extractFarmQuery(xmlText string) (uid, query string, ok bool) {
	m := rePagePath.FindStringSubmatch(xmlText)
	if len(m) < 2 {
		return "", "", false
	}
	pp := strings.TrimSpace(m[1])
	if strings.HasPrefix(pp, "<![CDATA[") && strings.HasSuffix(pp, "]]>") {
		pp = pp[len("<![CDATA[") : len(pp)-len("]]>")]
	}
	pp = html.UnescapeString(strings.TrimSpace(pp))
	idx := strings.IndexByte(pp, '?')
	if idx < 0 {
		return "", "", false
	}
	q := strings.TrimSpace(pp[idx:])
	vals, err := url.ParseQuery(strings.TrimPrefix(q, "?"))
	if err != nil {
		return "", "", false
	}
	u := strings.TrimSpace(vals.Get("uid"))
	if u == "" || vals.Get("openid") == "" || vals.Get("share_key") == "" {
		return "", "", false
	}
	return u, q, true
}
