// Package importer 把官方 Linux 微信 4.x 的本地数据（WCDB / SQLCipher4）解密并导入微存库。
//
// 干净室说明：SQLCipher4 页格式按其公开文档/默认参数自行实现（AES-256-CBC、
// PBKDF2-HMAC-SHA512 256000 次、HMAC-SHA512、每页保留 IV16+HMAC64=80 字节）。
// 未复制任何第三方工具代码。
package importer

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha512"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
)

const (
	PageSize    = 4096
	SaltSize    = 16
	KeySize     = 32
	IVSize      = 16
	HMACSize    = 64
	Reserve     = IVSize + HMACSize // 80，已是 AES 块整数倍
	KDFIter     = 256000
	FastKDFIter = 2
	hmacSaltXOR = 0x3a
)

var sqliteHeader = []byte("SQLite format 3\x00")

// ErrBadKey 表示 HMAC 校验失败（密钥/passphrase 不对或文件损坏）。
var ErrBadKey = errors.New("sqlcipher: hmac mismatch (wrong key or corrupt page)")

// Keys 为单个数据库派生后的密钥材料。
type Keys struct {
	EncKey  []byte // 32B AES-256
	HMACKey []byte // 32B（SQLCipher4 默认 hmac key 长度同 key 长度）
}

// DeriveFromPassphrase：passphrase + 库 salt → enc key（慢，256000 次）。
func DeriveFromPassphrase(passphrase, salt []byte) (Keys, error) {
	enc, err := pbkdf2.Key(sha512.New, string(passphrase), salt, KDFIter, KeySize)
	if err != nil {
		return Keys{}, err
	}
	return DeriveFromRawKey(enc, salt)
}

// DeriveFromRawKey：已知 32B 原始 enc key（旧版 x'..' 内存形态）→ 补 HMAC key。
func DeriveFromRawKey(encKey, salt []byte) (Keys, error) {
	if len(encKey) != KeySize {
		return Keys{}, fmt.Errorf("enc key must be %d bytes", KeySize)
	}
	hs := make([]byte, len(salt))
	for i, b := range salt {
		hs[i] = b ^ hmacSaltXOR
	}
	hk, err := pbkdf2.Key(sha512.New, string(encKey), hs, FastKDFIter, KeySize)
	if err != nil {
		return Keys{}, err
	}
	return Keys{EncKey: append([]byte(nil), encKey...), HMACKey: hk}, nil
}

// ReadSalt 读取加密库前 16 字节 salt。
func ReadSalt(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	salt := make([]byte, SaltSize)
	if _, err := io.ReadFull(f, salt); err != nil {
		return nil, err
	}
	if bytes.Equal(salt, sqliteHeader) {
		return nil, errors.New("file is plaintext sqlite, not sqlcipher")
	}
	return salt, nil
}

func pageHMAC(k Keys, body []byte, pgno uint32) []byte {
	m := hmac.New(sha512.New, k.HMACKey)
	m.Write(body)
	var pn [4]byte
	binary.LittleEndian.PutUint32(pn[:], pgno)
	m.Write(pn[:])
	return m.Sum(nil)
}

// VerifyFirstPage 只校验第 1 页 HMAC，用于快速判断密钥是否正确。
func VerifyFirstPage(path string, k Keys) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	page := make([]byte, PageSize)
	if _, err := io.ReadFull(f, page); err != nil {
		return err
	}
	end := PageSize - Reserve
	want := page[end+IVSize : end+IVSize+HMACSize]
	if !hmac.Equal(pageHMAC(k, page[SaltSize:end+IVSize], 1), want) {
		return ErrBadKey
	}
	return nil
}

// DecryptFile 把 SQLCipher4 库解密成标准 SQLite 文件（逐页校验 HMAC）。
func DecryptFile(inPath, outPath string, k Keys) error {
	data, err := os.ReadFile(inPath)
	if err != nil {
		return err
	}
	if len(data) == 0 || len(data)%PageSize != 0 {
		return fmt.Errorf("size %d not multiple of page size %d", len(data), PageSize)
	}
	block, err := aes.NewCipher(k.EncKey)
	if err != nil {
		return err
	}
	out := make([]byte, 0, len(data))
	for i := 0; i < len(data)/PageSize; i++ {
		pt, err := decryptPage(block, k, data[i*PageSize:(i+1)*PageSize], uint32(i+1))
		if err != nil {
			return err
		}
		out = append(out, pt...)
	}
	return os.WriteFile(outPath, out, 0o600)
}

// decryptPage 解密一页 SQLCipher4。pgno 从 1 起。
// 第 1 页前 16 字节是 salt（不加密），解密后换成 SQLite 文件头；页尾保留区清零。
// HMAC 覆盖密文‖IV，页号为小端 4 字节，与主库 DecryptFile 相同。
func decryptPage(block cipher.Block, k Keys, page []byte, pgno uint32) ([]byte, error) {
	if len(page) != PageSize || pgno == 0 {
		return nil, fmt.Errorf("page %d: bad page", pgno)
	}
	off := 0
	if pgno == 1 {
		off = SaltSize
	}
	end := PageSize - Reserve
	iv := page[end : end+IVSize]
	want := page[end+IVSize : end+IVSize+HMACSize]
	if !hmac.Equal(pageHMAC(k, page[off:end+IVSize], pgno), want) {
		return nil, fmt.Errorf("page %d: %w", pgno, ErrBadKey)
	}
	pt := make([]byte, end-off)
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(pt, page[off:end])
	out := make([]byte, PageSize)
	n := 0
	if pgno == 1 {
		copy(out, sqliteHeader)
		n = SaltSize
	}
	copy(out[n:], pt)
	return out, nil
}

// EncryptFile 把标准 SQLite（需每页末 80 字节为空闲，测试库满足）加密为 SQLCipher4 形态。
// 仅用于生成自测库，不用于生产。
func EncryptFile(inPath, outPath string, passphrase []byte) error {
	data, err := os.ReadFile(inPath)
	if err != nil {
		return err
	}
	if len(data)%PageSize != 0 {
		return fmt.Errorf("plaintext size %d not multiple of %d", len(data), PageSize)
	}
	salt := make([]byte, SaltSize)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	k, err := DeriveFromPassphrase(passphrase, salt)
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(k.EncKey)
	if err != nil {
		return err
	}
	out := make([]byte, 0, len(data))
	for i := 0; i < len(data)/PageSize; i++ {
		page := data[i*PageSize : (i+1)*PageSize]
		off := 0
		if i == 0 {
			off = SaltSize
		}
		end := PageSize - Reserve
		for _, b := range page[end:] {
			if b != 0 {
				return fmt.Errorf("page %d reserve area not empty; cannot encrypt losslessly", i+1)
			}
		}
		iv := make([]byte, IVSize)
		if _, err := rand.Read(iv); err != nil {
			return err
		}
		ct := make([]byte, end-off)
		cipher.NewCBCEncrypter(block, iv).CryptBlocks(ct, page[off:end])
		body := append(append([]byte{}, ct...), iv...)
		mac := pageHMAC(k, body, uint32(i+1))
		if i == 0 {
			out = append(out, salt...)
		}
		out = append(out, body...)
		out = append(out, mac...)
	}
	return os.WriteFile(outPath, out, 0o600)
}

// BuildVerifiablePage1 仅供测试：构造一个能通过 verifyPage1V4 的第 1 页（随机正文+正确 HMAC）。
// 不代表真实数据库内容，只用来验证取钥扫描/校验逻辑。
func BuildVerifiablePage1(encKey, salt []byte) ([]byte, error) {
	if len(encKey) != KeySize || len(salt) != SaltSize {
		return nil, fmt.Errorf("bad sizes")
	}
	k, err := DeriveFromRawKey(encKey, salt)
	if err != nil {
		return nil, err
	}
	page := make([]byte, PageSize)
	copy(page[:SaltSize], salt)
	end := PageSize - Reserve
	if _, err := rand.Read(page[SaltSize : end+IVSize]); err != nil {
		return nil, err
	}
	copy(page[end+IVSize:end+IVSize+HMACSize], pageHMAC(k, page[SaltSize:end+IVSize], 1))
	return page, nil
}
