package importer

// 把 SQLCipher / SQLite 的 *-wal 合并进已经解密（或本来就是明文）的主库副本。
//
// 帧格式按 SQLite WAL（文件头 32 字节、帧头 24 字节，均为明文；字段大端）。
// 只采用 salt 与文件头一致、校验和连续正确、且落在最后一个提交帧（含该帧）里的帧，
// 与 SQLite 恢复（walIndexRecover）一致。帧内数据页是写入 WAL 之前已经过
// SQLCipher codec 的页镜像：第 1 页前 16 字节为 salt，其余页整页加密，HMAC
// 页号用帧头里的数据库页号。-shm 只是索引，不参与合并。
//
// 本文件不读取页内容做日志；调用方只应报告路径、帧数和字节数。

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

const (
	walHeaderSize      = 32
	walFrameHeaderSize = 24
	walMagicLE         = 0x377f0682 // 校验和按小端解释
	walMagicBE         = 0x377f0683 // 校验和按大端解释
	walVersion         = 3007000
	// 单库页数上限（约 16GiB）。防止损坏的页号把进程撑爆。
	maxWALPages = 4 << 20
)

// WALMerge 是一次 -wal 合并的计数。不含密钥，不含页内容。
type WALMerge struct {
	Bytes  int64 // -wal 文件大小；文件不存在为 0
	Frames int   // 写入明文库的已提交帧数
	Note   string
}

// MergeWALInto 读取 walPath，把已提交的数据页合并进 outPath（就地覆盖）。
// enc 为 nil 表示帧内是明文页（明文库）；非 nil 时用该库密钥解密。
// 没有 wal、空文件，或 SQLite 自己也会忽略的坏文件头：不改 outPath。
// 已提交帧无法解密、或合并后的库打不开：返回错误，调用方应丢弃 outPath。
func MergeWALInto(outPath, walPath string, enc *Keys) (WALMerge, error) {
	st, err := os.Stat(walPath)
	if err != nil {
		if os.IsNotExist(err) {
			return WALMerge{}, nil
		}
		return WALMerge{}, errors.New("读取 wal 失败")
	}
	wal, err := os.ReadFile(walPath)
	if err != nil {
		return WALMerge{Bytes: st.Size()}, errors.New("读取 wal 失败")
	}
	db, err := os.ReadFile(outPath)
	if err != nil {
		return WALMerge{Bytes: int64(len(wal))}, errors.New("读取已解密库失败")
	}
	merged, m, err := mergeWALBytes(db, wal, enc)
	if err != nil {
		return m, err
	}
	if merged == nil {
		return m, nil
	}
	if err := os.WriteFile(outPath, merged, 0o600); err != nil {
		return m, errors.New("写回合并库失败")
	}
	if err := assertReadableSQLite(outPath); err != nil {
		return m, err
	}
	return m, nil
}

func mergeWALBytes(db, wal []byte, enc *Keys) ([]byte, WALMerge, error) {
	m := WALMerge{Bytes: int64(len(wal))}
	if len(wal) == 0 {
		return nil, m, nil
	}
	if len(wal) < walHeaderSize {
		m.Note = "wal 短于文件头，未合并"
		return nil, m, nil
	}
	magic := binary.BigEndian.Uint32(wal[0:4])
	if magic != walMagicLE && magic != walMagicBE {
		m.Note = "wal 头 magic 无效，未合并"
		return nil, m, nil
	}
	little := magic == walMagicLE
	version := binary.BigEndian.Uint32(wal[4:8])
	pageSize := binary.BigEndian.Uint32(wal[8:12])
	if pageSize != PageSize {
		if pageSize < 512 || pageSize&(pageSize-1) != 0 || pageSize > 65536 {
			m.Note = "wal 页大小无效，未合并"
			return nil, m, nil
		}
		return nil, m, fmt.Errorf("wal 页大小 %d 与主库 %d 不一致", pageSize, PageSize)
	}
	if version != walVersion {
		return nil, m, fmt.Errorf("wal 版本 %d 无法识别", version)
	}
	s0, s1 := walChecksum(wal[:24], 0, 0, little)
	if s0 != binary.BigEndian.Uint32(wal[24:28]) || s1 != binary.BigEndian.Uint32(wal[28:32]) {
		m.Note = "wal 头校验和不通过，未合并"
		return nil, m, nil
	}
	salt := wal[16:24]
	frameSize := walFrameHeaderSize + PageSize
	nFrame := (len(wal) - walHeaderSize) / frameSize

	type frame struct {
		pgno   uint32
		commit uint32
		page   []byte
	}
	frames := make([]frame, 0, nFrame)
	mx := 0
	nTruncate := 0
	for i := 0; i < nFrame; i++ {
		off := walHeaderSize + i*frameSize
		fh := wal[off : off+walFrameHeaderSize]
		page := wal[off+walFrameHeaderSize : off+frameSize]
		if !bytes.Equal(fh[8:16], salt) {
			break
		}
		pgno := binary.BigEndian.Uint32(fh[0:4])
		if pgno == 0 {
			break
		}
		ns0, ns1 := walChecksum(fh[:8], s0, s1, little)
		ns0, ns1 = walChecksum(page, ns0, ns1, little)
		if ns0 != binary.BigEndian.Uint32(fh[16:20]) || ns1 != binary.BigEndian.Uint32(fh[20:24]) {
			break
		}
		s0, s1 = ns0, ns1
		commit := binary.BigEndian.Uint32(fh[4:8])
		if pgno > maxWALPages || commit > maxWALPages {
			return nil, m, fmt.Errorf("wal 帧 %d 页号或提交大小超出上限", i+1)
		}
		frames = append(frames, frame{pgno: pgno, commit: commit, page: page})
		if commit > 0 {
			mx = len(frames)
			nTruncate = int(commit)
		}
	}
	if mx == 0 {
		return nil, m, nil
	}
	if len(db) == 0 || len(db)%PageSize != 0 {
		return nil, m, fmt.Errorf("主库大小 %d 不是页大小整数倍", len(db))
	}

	var block cipher.Block
	if enc != nil {
		b, err := aes.NewCipher(enc.EncKey)
		if err != nil {
			return nil, m, errors.New("初始化解密失败")
		}
		block = b
	}

	out := append([]byte(nil), db...)
	for i := 0; i < mx; i++ {
		fr := frames[i]
		var plain []byte
		switch {
		case enc == nil:
			plain = append([]byte(nil), fr.page...)
		case pageAllZero(fr.page):
			// SQLCipher 对全零页（短读）不解密。这里同样写成空页，避免误判 HMAC 失败。
			plain = make([]byte, PageSize)
		default:
			pt, err := decryptPage(block, *enc, fr.page, fr.pgno)
			if err != nil {
				if errors.Is(err, ErrBadKey) {
					return nil, m, fmt.Errorf("wal 帧 %d 页 %d HMAC 不通过", i+1, fr.pgno)
				}
				return nil, m, fmt.Errorf("wal 帧 %d 页 %d 解密失败", i+1, fr.pgno)
			}
			plain = pt
		}
		need := int(fr.pgno) * PageSize
		if need > len(out) {
			out = append(out, make([]byte, need-len(out))...)
		}
		copy(out[(fr.pgno-1)*PageSize:need], plain)
	}
	want := nTruncate * PageSize
	switch {
	case want > len(out):
		out = append(out, make([]byte, want-len(out))...)
	case want < len(out):
		out = out[:want]
	}
	m.Frames = mx
	return out, m, nil
}

func pageAllZero(p []byte) bool {
	for _, b := range p {
		if b != 0 {
			return false
		}
	}
	return true
}

// walChecksum 是 SQLite walChecksumBytes。little 为真时按小端取每 8 字节中的两个 uint32
// （magic 0x377f0682）；否则按大端（magic 0x377f0683）。加法按 uint32 回绕。
func walChecksum(data []byte, s0, s1 uint32, little bool) (uint32, uint32) {
	for i := 0; i+8 <= len(data); i += 8 {
		var x0, x1 uint32
		if little {
			x0 = binary.LittleEndian.Uint32(data[i:])
			x1 = binary.LittleEndian.Uint32(data[i+4:])
		} else {
			x0 = binary.BigEndian.Uint32(data[i:])
			x1 = binary.BigEndian.Uint32(data[i+4:])
		}
		s0 += x0 + s1
		s1 += x1 + s0
	}
	return s0, s1
}

func sqliteReadOnlyDSN(path string) string {
	p := filepath.ToSlash(path)
	const q = "mode=ro&immutable=1"
	if strings.HasPrefix(p, "/") {
		return (&url.URL{Scheme: "file", Path: p, RawQuery: q}).String()
	}
	// Windows 盘符路径不用 file:///C: 这种三斜线形式。
	return "file:" + p + "?" + q
}

func assertReadableSQLite(path string) error {
	db, err := sql.Open("sqlite", sqliteReadOnlyDSN(path))
	if err != nil {
		return errors.New("合并后的库无法打开")
	}
	defer db.Close()
	var n int
	if err := db.QueryRow(`SELECT count(*) FROM sqlite_master`).Scan(&n); err != nil {
		return errors.New("合并后的库无法读取")
	}
	return nil
}
