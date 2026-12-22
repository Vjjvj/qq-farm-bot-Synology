package importer

// 微信 4.x 每个库有自己的 salt（文件前 16 字节），也可能有自己的 enc key。
// 内存扫描（Config.Cipher / x'..'）会给出多组「enc key [+ 嵌入 salt]」候选；
// 这里把候选逐个对每个库的第 1 页做 HMAC 校验，建立「库 → 密钥」映射，再逐库解密。
// 校验算法与 wcdb-key-tool（MIT）verify_enc_key 一致：
//   mac_salt = salt ^ 0x3a；mac_key = PBKDF2-HMAC-SHA512(enc_key, mac_salt, 2, 32)；
//   HMAC-SHA512(page1[16:4096-80+16] ‖ LE32(1)) == page1[4096-64:]。
// enc key 本身直接用作 AES key（不再派生）。日志只写数量与原因，绝不写密钥。

import (
	"bytes"
	"crypto/hmac"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// KeyCandidate 是内存里找到的一组候选：32 字节 enc key，Salt 为嵌入 salt（hex，可能为空）。
type KeyCandidate struct {
	Key  []byte
	Salt string
}

// DBFile 是 db_storage 下的一个库。
type DBFile struct {
	Rel   string // 相对 db_storage，正斜杠
	Path  string
	Salt  string // hex；明文库为空
	Plain bool
	page1 []byte
}

// CollectDBFiles 列出 root 下全部 *.db（跳过 -wal/-shm、小于一页的文件）。
// -wal 不单独当成一个库；DecryptAll / DecryptDir 解密主库后会按同一密钥把它合并进去。
func CollectDBFiles(root string) ([]DBFile, error) {
	var out []DBFile
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil // 单个目录读不了不影响其它库
		}
		if d.IsDir() || !strings.EqualFold(filepath.Ext(p), ".db") {
			return nil
		}
		f, err := os.Open(p)
		if err != nil {
			return nil
		}
		page := make([]byte, PageSize)
		_, rerr := io.ReadFull(f, page)
		f.Close()
		if rerr != nil {
			return nil
		}
		rel, _ := filepath.Rel(root, p)
		db := DBFile{Rel: filepath.ToSlash(rel), Path: p, page1: page}
		if bytes.Equal(page[:SaltSize], sqliteHeader) {
			db.Plain = true
		} else {
			db.Salt = hex.EncodeToString(page[:SaltSize])
		}
		out = append(out, db)
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Rel < out[j].Rel })
	return out, err
}

// verifyPage1V4 按 SQLCipher4（HMAC-SHA512，reserve 80）校验第 1 页。
func verifyPage1V4(page1, encKey []byte) bool {
	if len(page1) < PageSize || len(encKey) != KeySize {
		return false
	}
	k, err := DeriveFromRawKey(encKey, page1[:SaltSize])
	if err != nil {
		return false
	}
	end := PageSize - Reserve
	return hmac.Equal(pageHMAC(k, page1[SaltSize:end+IVSize], 1), page1[end+IVSize:end+IVSize+HMACSize])
}

// KeyMatcher 维护「库 → 已验证密钥」。不并发安全。
type KeyMatcher struct {
	Files     []DBFile
	keys      map[int][]byte
	saltSeen  map[string]bool // 有候选的嵌入 salt 等于该 salt
	tried     map[string]bool // 已试过的 key（hex）
	verified  [][]byte
	Candidate int // 收到的不重复候选数
}

func NewKeyMatcher(files []DBFile) *KeyMatcher {
	return &KeyMatcher{Files: files, keys: map[int][]byte{}, saltSeen: map[string]bool{}, tried: map[string]bool{}}
}

// Unresolved 返回还没找到密钥的加密库数量。
func (m *KeyMatcher) Unresolved() int {
	n := 0
	for i, f := range m.Files {
		if !f.Plain && m.keys[i] == nil {
			n++
		}
	}
	return n
}

// Salts 返回尚未解决的 salt 集合（供 legacy 扫描过滤 x'enc+salt'）。
func (m *KeyMatcher) Salts() map[string]bool {
	out := map[string]bool{}
	for i, f := range m.Files {
		if !f.Plain && m.keys[i] == nil {
			out[f.Salt] = true
		}
	}
	return out
}

// Offer 校验一个候选：对每个尚未解决的库都试（同一把 key 可能对应多个不同 salt 的库）。
// 返回本次新解决的库数量。
func (m *KeyMatcher) Offer(c KeyCandidate) int {
	if len(c.Key) != KeySize {
		return 0
	}
	if c.Salt != "" {
		m.saltSeen[strings.ToLower(c.Salt)] = true
	}
	h := hex.EncodeToString(c.Key)
	if m.tried[h] {
		return 0
	}
	m.tried[h] = true
	m.Candidate++
	n := 0
	for i, f := range m.Files {
		if f.Plain || m.keys[i] != nil {
			continue
		}
		if verifyPage1V4(f.page1, c.Key) {
			m.keys[i] = append([]byte(nil), c.Key...)
			n++
		}
	}
	if n > 0 {
		m.verified = append(m.verified, append([]byte(nil), c.Key...))
	}
	return n
}

// VerifiedKeys 返回通过校验的不同 key 数量。
func (m *KeyMatcher) VerifiedKeys() int { return len(m.verified) }

// KeyAt 返回第 i 个库的已验证密钥（仅供同进程内部解密；调用方不得写入日志）。
func (m *KeyMatcher) KeyAt(i int) []byte {
	if i < 0 || i >= len(m.Files) {
		return nil
	}
	return m.keys[i]
}

// DBResult 是单库结果（不含密钥、不含页内容）。
type DBResult struct {
	Rel       string
	OK        bool
	How       string
	Reason    string
	WALFrames int    // 合并进明文库的已提交帧数
	WALBytes  int64  // 同目录 -wal 的字节数；没有文件则为 0
	WALNote   string // 未合并时的短原因；空表示无 wal 或已合并
}

// reason 给出未解决库的失败原因。
func (m *KeyMatcher) reason(i int) string {
	f := m.Files[i]
	if m.Candidate == 0 {
		return "没有任何候选密钥"
	}
	if m.saltSeen[f.Salt] {
		return fmt.Sprintf("有对应 salt 的候选，但 HMAC 校验不通过（共试 %d 个候选）", m.Candidate)
	}
	return fmt.Sprintf("没有对应 salt 的候选密钥，其它 %d 个候选 HMAC 均不通过", m.Candidate)
}

// DecryptAll 把已映射的库解密到 dstRoot（保持相对路径），明文库直接复制。
// 同目录的 -wal 会按 SQLite 提交帧合并进副本（加密库用该库密钥解密数据页）。
// 返回成功数量和逐库结果。日志只应使用 Rel / 计数 / Reason，不要打印密钥。
func (m *KeyMatcher) DecryptAll(dstRoot string) (int, []DBResult) {
	ok := 0
	res := make([]DBResult, 0, len(m.Files))
	for i, f := range m.Files {
		r := DBResult{Rel: f.Rel}
		out := filepath.Join(dstRoot, filepath.FromSlash(f.Rel))
		if err := os.MkdirAll(filepath.Dir(out), 0o700); err != nil {
			r.Reason = "建目录失败"
			res = append(res, r)
			continue
		}
		switch {
		case f.Plain:
			b, err := os.ReadFile(f.Path)
			if err == nil {
				err = os.WriteFile(out, b, 0o600)
			}
			var wm WALMerge
			if err == nil {
				wm, err = MergeWALInto(out, f.Path+"-wal", nil)
			}
			r.WALFrames, r.WALBytes, r.WALNote = wm.Frames, wm.Bytes, wm.Note
			if err != nil {
				_ = os.Remove(out)
				r.Reason = "复制明文库或合并 wal 失败：" + shortErr(err)
			} else {
				r.OK, r.How = true, "plain"
				if wm.Frames > 0 {
					r.How = "plain+wal"
				}
			}
		case m.keys[i] == nil:
			r.Reason = m.reason(i)
		default:
			k, err := DeriveFromRawKey(m.keys[i], mustHex(f.Salt))
			if err == nil {
				err = DecryptFile(f.Path, out, k)
			}
			var wm WALMerge
			if err == nil {
				wm, err = MergeWALInto(out, f.Path+"-wal", &k)
			}
			r.WALFrames, r.WALBytes, r.WALNote = wm.Frames, wm.Bytes, wm.Note
			if err != nil {
				_ = os.Remove(out)
				r.Reason = "解密或合并 wal 失败：" + shortErr(err)
			} else {
				r.OK, r.How = true, "sqlcipher4-sha512"
				if wm.Frames > 0 {
					r.How = "sqlcipher4-sha512+wal"
				}
			}
		}
		if r.OK {
			ok++
		}
		res = append(res, r)
	}
	return ok, res
}

func mustHex(s string) []byte { b, _ := hex.DecodeString(s); return b }

func shortErr(err error) string {
	s := err.Error()
	if len(s) > 80 {
		s = s[:80]
	}
	return s
}
