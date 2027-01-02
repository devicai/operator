package main

import (
	"archive/tar"
	"bytes"
	"io"
	"testing"
)

type item struct {
	name, data string
	mode       int64
	kind       byte
}

func fixture(t *testing.T, items ...item) []byte {
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	for _, v := range items {
		h := tar.Header{Name: v.name, Mode: v.mode, Typeflag: v.kind, Size: int64(len(v.data)), Format: tar.FormatGNU}
		if err := tw.WriteHeader(&h); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(tw, v.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}
func TestDelta(t *testing.T) {
	base := fixture(t, item{"etc/same", "one", 0644, '0'}, item{"etc/mode", "same", 0644, '0'}, item{"unchanged", "yes", 0644, '0'}, item{"deleted", "x", 0, '0'})
	binary := "workspace/" + string(bytes.Repeat([]byte{0xfe}, 120))
	data := fixture(t, item{"etc/same", "two", 0644, '0'}, item{"etc/mode", "same", 0000, '0'}, item{"unchanged", "yes", 0644, '0'}, item{"workspace/", "", 0600, '5'}, item{binary, "raw", 0000, '0'}, item{"tmp/excluded", "foo", 0, '0'})
	m := index{}
	if _, err := scan(bytes.NewReader(base), m, nil, filter{}); err != nil {
		t.Fatal(err)
	}
	var target bytes.Buffer
	tw := tar.NewWriter(&target)
	r, err := scan(bytes.NewReader(data), m, tw, filter{Prefixes: []string{"/tmp"}})
	if err != nil {
		t.Fatal(err)
	}
	if err = tw.Close(); err != nil {
		t.Fatal(err)
	}
	if r.Changed != 4 || len(r.Deletes) != 1 || r.Deletes[0] != "/deleted" || r.Excluded != 1 {
		t.Fatal(r)
	}
	tr := tar.NewReader(&target)
	for _, f := range []item{{"etc/same", "two", 0644, '0'}, {"etc/mode", "same", 0, '0'}, {binary, "raw", 0, '0'}, {"workspace", "", 0600, '5'}} {
		h, err := tr.Next()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(tr)
		if err != nil || h.Name != f.name || h.Mode != f.mode || h.Typeflag != f.kind || string(b) != f.data {
			t.Fatal(h.Name, err)
		}
	}
}
func TestRejectPartial(t *testing.T) {
	data := fixture(t, item{"foo", "x", 0600, '0'})
	for _, b := range [][]byte{data[:550], data[:len(data)-512], fixture(t, item{"../outside", "x", 0600, '0'}), fixture(t, item{"foo", "", 0, '0'}, item{"foo", "x", 1, '0'})} {
		if _, err := scan(bytes.NewReader(b), index{}, nil, filter{}); err == nil {
			t.Fatal("accepted invalid export")
		}
	}
}

func TestHardLinkCopyUp(t *testing.T) {
	for _, split := range []bool{false, true} {
		makeArchive := func(link bool) []byte {
			var b bytes.Buffer
			tw := tar.NewWriter(&b)
			for _, name := range []string{"a", "b"} {
				h := &tar.Header{Name: name, Mode: 0644, Typeflag: tar.TypeReg, Size: 1}
				if name == "b" && link {
					h.Linkname = "a"
					h.Typeflag = tar.TypeLink
					h.Size = 0
				}
				if err := tw.WriteHeader(h); err != nil {
					t.Fatal(err)
				}
				if h.Size > 0 {
					if _, err := tw.Write([]byte("x")); err != nil {
						t.Fatal(err)
					}
				}
			}
			if err := tw.Close(); err != nil {
				t.Fatal(err)
			}
			return b.Bytes()
		}
		m := index{}
		if _, err := scan(bytes.NewReader(makeArchive(split)), m, nil, filter{}); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		tw := tar.NewWriter(&out)
		r, err := scan(bytes.NewReader(makeArchive(!split)), m, tw, filter{})
		if err != nil || r.Changed != 1 || len(r.Deletes) > 0 {
			t.Fatal(r, err)
		}
		if err := tw.Close(); err != nil {
			t.Fatal(err)
		}
		tr := tar.NewReader(&out)
		h, err := tr.Next()
		if err != nil || h.Name != "b" || split != (h.Typeflag == tar.TypeReg) || (!split && h.Linkname != "a") {
			t.Fatal(h, err)
		}
		if split {
			if data, err := io.ReadAll(tr); err != nil || string(data) != "x" {
				t.Fatal(err)
			}
		}
	}
}

func TestBrowserIsolation(t *testing.T) {
	var data, out bytes.Buffer
	writer := tar.NewWriter(&data)
	for _, name := range []string{"run/devic-browser/profile", "workspace/download"} {
		h := tar.Header{Name: name, Uid: 18081, Gid: 18080, Mode: 0660, Size: 1, Typeflag: tar.TypeReg}
		if err := writer.WriteHeader(&h); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write([]byte("x")); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	dst := tar.NewWriter(&out)
	r, err := scan(&data, index{}, dst, filter{Browser: true, Prefixes: []string{"/run"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := dst.Close(); err != nil {
		t.Fatal(err)
	}
	if !r.Browser || len(r.Downloads) != 1 || r.Downloads[0] != "download" {
		t.Fatal(r)
	}
	tr := tar.NewReader(&out)
	h, err := tr.Next()
	if err != nil || h.Name != "workspace/download" || h.Uid != 18081 || h.Gid != 18080 || h.Mode != 0660 {
		t.Fatal(h, err)
	}
	if _, err := tr.Next(); err != io.EOF {
		t.Fatal("extra browser data")
	}
}
