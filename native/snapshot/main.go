// The helper has no Docker credentials or socket client. Its only inputs are
// streams supplied by the worker. Never extract a guest pathname on the host.
package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/gob"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"unicode/utf8"
)

const maxEntries = 500000
const maxBytes = int64(32 << 30)
const memoryFile = 1 << 20

type filter struct {
	Prefixes, Segments, Subpaths []string
	Browser                      bool
}

func (f filter) skip(n string) bool {
	for _, p := range f.Prefixes {
		if n == p || strings.HasPrefix(n, p+"/") {
			return true
		}
	}
	for _, p := range f.Subpaths {
		if strings.Contains(n+"/", "/"+p+"/") {
			return true
		}
	}
	for _, component := range strings.Split(n, "/") {
		if strings.HasPrefix(component, ".devic-runtime-") {
			return true
		}
		for _, s := range f.Segments {
			if component == s {
				return true
			}
		}
	}
	return false
}

type entry struct {
	Kind       byte
	Mode, Size int64
	UID, GID   int
	Link       string
	SHA        [32]byte
}
type index map[string]entry
type report struct {
	Browser   bool     `json:"browser,omitempty"`
	Downloads []string `json:"downloads,omitempty"`
	Changed   int      `json:"changed"`
	Excluded  int      `json:"excluded"`
	Deletes   []string `json:"deletes"`
}

// Only files with matching metadata need to be held while checking their
// content. Spill one such file at a time to an unlinked, private scratch file.
func (m index) add(tw *tar.Writer, h *tar.Header, reader io.Reader, n string) (bool, error) {
	e := entry{Kind: h.Typeflag, Mode: h.Mode, Size: h.Size, UID: h.Uid, GID: h.Gid, Link: h.Linkname}
	old, exists := m[n]
	if tw == nil {
		if h.Typeflag == tar.TypeReg {
			hash := sha256.New()
			if _, err := io.Copy(hash, reader); err != nil {
				return false, err
			}
			copy(e.SHA[:], hash.Sum(nil))
		}
		m[n] = e
		return false, nil
	}
	if exists {
		delete(m, n)
		// Docker can split a hard-link group during copy-up, or choose
		// a different member as its first (regular) entry. Always emit
		// the new representation. A hard-link target must have been
		// validated as a regular file earlier in the current export.
		if e.Kind != old.Kind && !((old.Kind == tar.TypeLink && e.Kind == tar.TypeReg) ||
			(old.Kind == tar.TypeReg && e.Kind == tar.TypeLink)) {
			return false, errors.New("unsupported type replacement")
		}
		oldSHA := old.SHA
		old.SHA = [32]byte{}
		if old == e && e.Kind != tar.TypeLink {
			if h.Typeflag != tar.TypeReg {
				return false, nil
			}
			hash := sha256.New()
			var scratch io.ReadWriter
			if h.Size > memoryFile {
				file, err := os.CreateTemp("", "operator-compare-*")
				if err != nil {
					return false, err
				}
				defer file.Close()
				if err = os.Remove(file.Name()); err != nil {
					return false, err
				}
				scratch = file
			} else {
				scratch = &bytes.Buffer{}
			}
			if _, err := io.Copy(io.MultiWriter(hash, scratch), reader); err != nil {
				return false, err
			}
			if bytes.Equal(oldSHA[:], hash.Sum(nil)) {
				return false, nil
			}
			if file, ok := scratch.(*os.File); ok {
				if _, err := file.Seek(0, 0); err != nil {
					return false, err
				}
			}
			reader = scratch
		}
	}
	// GNU long names are byte strings, including for non-UTF-8 paths. Do
	// not pass through arbitrary PAX overrides, security attributes or names.
	out := &tar.Header{Typeflag: e.Kind, Name: n[1:], Linkname: e.Link, Size: e.Size, Mode: e.Mode, Uid: e.UID, Gid: e.GID, ModTime: h.ModTime, Format: tar.FormatGNU}
	if err := tw.WriteHeader(out); err != nil {
		return false, err
	}
	_, err := io.Copy(tw, reader)
	return true, err
}

func scan(input io.Reader, m index, tw *tar.Writer, f filter) (report, error) {
	var r = report{Deletes: []string{}, Browser: f.Browser}
	// archive/tar accepts an EOF without either footer block. Require both,
	// even if the last member on a disconnected stream happened to be whole.
	src := &io.LimitedReader{R: input, N: maxBytes + 1}
	tr := tar.NewReader(src)
	seen := map[string]byte{}
	var directories []*tar.Header
	for {
		before := src.N
		h, err := tr.Next()
		if err == io.EOF {
			if before-src.N < 1024 || len(seen) == 0 {
				return r, io.ErrUnexpectedEOF
			}
			// Docker exports end on the second zero block.
			if n, err := io.Copy(io.Discard, src); err != nil || n != 0 || src.N <= 0 {
				return r, errors.New("invalid archive end")
			}
			break
		}
		if err != nil {
			return r, err
		}
		raw := strings.TrimSuffix(h.Name, "/")
		if raw == "." && h.Typeflag == tar.TypeDir {
			continue
		}
		n := "/" + raw
		if raw == "" || path.Clean(n) != n || strings.ContainsAny(n, "\x00\n") || len(n) > 4096 || len(seen) >= maxEntries || seen[n] != 0 {
			return r, errors.New("invalid archive member")
		}
		if f.skip(n) {
			r.Excluded++
			continue
		}
		switch h.Typeflag {
		case tar.TypeReg, tar.TypeDir, tar.TypeSymlink:
		case tar.TypeLink:
			if seen["/"+h.Linkname] != tar.TypeReg {
				return r, errors.New("invalid hard link")
			}
		default:
			return r, errors.New("unsupported file type")
		}
		if len(h.Xattrs) > 0 {
			return r, errors.New("unsupported extended attributes")
		}
		seen[n] = h.Typeflag
		// Writing a restrictive directory mode before its children makes a
		// capability-free restore fail. Apply directory metadata bottom-up.
		if tw != nil && h.Typeflag == tar.TypeDir {
			directories = append(directories, h)
			continue
		}
		// Immutable system hard links cannot be recreated by the non-root
		// browser user. Only omit exact links to the same trusted base target.
		if f.Browser && tw != nil && h.Typeflag == tar.TypeLink && h.Uid == 0 {
			old, ok := m[n]
			if !ok || old.Kind != tar.TypeLink || old.Link != h.Linkname || old.UID != h.Uid || old.GID != h.Gid || old.Mode != h.Mode {
				return r, errors.New("unexpected browser system link")
			}
			delete(m, n)
			continue
		}
		added, err := m.add(tw, h, tr, n)
		if err != nil {
			return r, err
		}
		if added {
			if f.Browser && h.Uid == 18081 {
				if path.Dir(n) != "/workspace" || h.Typeflag != tar.TypeReg || h.Gid != 18080 || h.Mode != 0660 || !utf8.ValidString(n) || len(r.Downloads) >= 1024 {
					return r, errors.New("unsupported browser download")
				}
				r.Downloads = append(r.Downloads, path.Base(n))
			}
			r.Changed++
		}
	}
	if tw != nil {
		sort.Slice(directories, func(i, j int) bool { return directories[i].Name > directories[j].Name })
		for _, h := range directories {
			added, err := m.add(tw, h, bytes.NewReader(nil), "/"+strings.TrimSuffix(h.Name, "/"))
			if err != nil {
				return r, err
			}
			if added {
				r.Changed++
			}
		}
		for n := range m {
			if strings.ContainsRune(n, '\r') || !utf8.ValidString(n) {
				return r, errors.New("unrepresentable deletion")
			}
			r.Deletes = append(r.Deletes, n)
		}
		sort.Strings(r.Deletes)
		if len(r.Deletes) > 20000 {
			return r, errors.New("too many deletions")
		}
	}
	return r, nil
}

func run() error {
	var f filter
	if err := json.Unmarshal([]byte(os.Getenv("OPERATOR_FILTER")), &f); err != nil {
		return err
	}
	m := index{}
	if len(os.Args) == 2 && os.Args[1] == "index" {
		if _, err := scan(os.Stdin, m, nil, f); err != nil {
			return err
		}
		enc, _ := gzip.NewWriterLevel(os.Stdout, gzip.BestSpeed)
		if err := gob.NewEncoder(enc).Encode(m); err != nil {
			return err
		}
		return enc.Close()
	}
	// FD 3 only contains a trusted, locally generated base index.
	base, err := gzip.NewReader(os.NewFile(3, "index"))
	if err != nil {
		return err
	}
	if err = gob.NewDecoder(base).Decode(&m); err != nil {
		return err
	}
	if _, err = io.Copy(io.Discard, base); err != nil {
		return err
	}
	tw := tar.NewWriter(os.Stdout)
	r, err := scan(os.Stdin, m, tw, f)
	if err != nil {
		return err
	}
	if err = tw.Close(); err != nil {
		return err
	}
	return json.NewEncoder(os.NewFile(4, "report")).Encode(r)
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "invalid or incomplete filesystem export")
		os.Exit(1)
	}
}
