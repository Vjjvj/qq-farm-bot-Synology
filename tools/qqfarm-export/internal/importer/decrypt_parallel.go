package importer

import (
	"crypto/aes"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
)

// DecryptMeter 是解密进度。只含页数和文件数。
type DecryptMeter struct {
	FilesDone  atomic.Int64
	FilesTotal int
	PagesDone  atomic.Int64
	PagesTotal int64
}

// DecryptFileN 用 workers 个协程解密 SQLCipher 页（含 HMAC）。workers<1 时按 1。
// 按页 ReadAt/WriteAt，不把整库读进内存。
func DecryptFileN(inPath, outPath string, k Keys, workers int) error {
	if workers < 1 {
		workers = 1
	}
	in, err := os.Open(inPath)
	if err != nil {
		return err
	}
	defer in.Close()
	st, err := in.Stat()
	if err != nil {
		return err
	}
	size := st.Size()
	if size == 0 || size%PageSize != 0 {
		return fmt.Errorf("size %d not multiple of page size %d", size, PageSize)
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		return err
	}
	out, err := os.OpenFile(outPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()
	if err := out.Truncate(size); err != nil {
		return err
	}
	block, err := aes.NewCipher(k.EncKey)
	if err != nil {
		return err
	}
	npages := int(size / PageSize)
	if npages < workers*4 {
		workers = 1
	}
	var mu sync.Mutex
	var first error
	setErr := func(e error) {
		if e == nil {
			return
		}
		mu.Lock()
		if first == nil {
			first = e
		}
		mu.Unlock()
	}
	jobs := make(chan int, workers)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, PageSize)
			for i := range jobs {
				mu.Lock()
				bad := first != nil
				mu.Unlock()
				if bad {
					continue
				}
				if _, e := in.ReadAt(buf, int64(i)*PageSize); e != nil {
					setErr(e)
					continue
				}
				pt, e := decryptPage(block, k, buf, uint32(i+1))
				if e != nil {
					setErr(e)
					continue
				}
				if _, e := out.WriteAt(pt, int64(i)*PageSize); e != nil {
					setErr(e)
				}
			}
		}()
	}
	for i := 0; i < npages; i++ {
		mu.Lock()
		bad := first != nil
		mu.Unlock()
		if bad {
			break
		}
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	if first != nil {
		_ = os.Remove(outPath)
		return first
	}
	return nil
}

// DecryptAllN 解密已对上密钥的库。大库用页级并发，小库用文件级并发，总并发不超过 workers。
func (m *KeyMatcher) DecryptAllN(dstRoot string, workers int, meter *DecryptMeter) (int, []DBResult) {
	if workers < 1 {
		workers = 1
	}
	res := make([]DBResult, len(m.Files))
	if meter != nil {
		meter.FilesTotal = len(m.Files)
		var pages int64
		for _, f := range m.Files {
			if st, err := os.Stat(f.Path); err == nil && st.Size() > 0 {
				pages += st.Size() / PageSize
			}
		}
		meter.PagesTotal = pages
	}
	fileW, pageW := 1, workers
	if len(m.Files) > 1 && !hasLargeDB(m.Files) {
		fileW, pageW = workers, 1
	}
	jobs := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < fileW; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				res[i] = m.decryptOne(dstRoot, i, pageW, meter)
			}
		}()
	}
	for i := range m.Files {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	ok := 0
	for _, r := range res {
		if r.OK {
			ok++
		}
	}
	return ok, res
}

func hasLargeDB(files []DBFile) bool {
	for _, f := range files {
		st, err := os.Stat(f.Path)
		if err == nil && st.Size() >= 8<<20 {
			return true
		}
	}
	return false
}

func (m *KeyMatcher) decryptOne(dstRoot string, i, pageW int, meter *DecryptMeter) DBResult {
	f := m.Files[i]
	r := DBResult{Rel: f.Rel}
	out := filepath.Join(dstRoot, filepath.FromSlash(f.Rel))
	if err := os.MkdirAll(filepath.Dir(out), 0o700); err != nil {
		r.Reason = "建目录失败"
		return r
	}
	switch {
	case f.Plain:
		if err := copyFile(f.Path, out); err != nil {
			r.Reason = "复制明文库失败"
			return r
		}
		wm, err := MergeWALInto(out, f.Path+"-wal", nil)
		r.WALFrames, r.WALBytes, r.WALNote = wm.Frames, wm.Bytes, wm.Note
		if err != nil {
			_ = os.Remove(out)
			r.Reason = "合并 wal 失败：" + shortErr(err)
			return r
		}
		r.OK, r.How = true, "plain"
		if wm.Frames > 0 {
			r.How = "plain+wal"
		}
	case m.keys[i] == nil:
		r.Reason = m.reason(i)
	default:
		k, err := DeriveFromRawKey(m.keys[i], mustHex(f.Salt))
		if err == nil {
			err = DecryptFileN(f.Path, out, k, pageW)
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
	if meter != nil {
		meter.FilesDone.Add(1)
		if st, err := os.Stat(f.Path); err == nil {
			meter.PagesDone.Add(st.Size() / PageSize)
		}
	}
	return r
}
