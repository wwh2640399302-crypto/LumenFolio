package devicehttp

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"lumenfolio/identity"
)

// 同一进程的图库、传图和 OTA 各自创建 http.Client，共享配对结果。
var lanHosts sync.Map
var credentials = struct {
	sync.Mutex
	dir  string
	keys map[string][]byte
}{keys: make(map[string][]byte)}

// SetCredentialDirectory 指定应用私有目录。Android 使用不参与云备份的目录。
func SetCredentialDirectory(dir string) {
	credentials.Lock()
	defer credentials.Unlock()
	credentials.dir = dir
}

func keyPath(id string) string {
	dir := credentials.dir
	if dir == "" && runtime.GOOS != "android" {
		if root, err := os.UserConfigDir(); err == nil {
			dir = filepath.Join(root, "LumenFolio")
		}
	}
	if dir == "" || identity.Parse(id) == "" {
		return ""
	}
	return filepath.Join(dir, "lan-"+strings.ReplaceAll(id, ":", "")+".key")
}

// 只信任加密蓝牙响应，磁盘写失败时仍可在本次进程使用。
func rememberLANKey(value string) {
	id, raw, ok := strings.Cut(value, "/")
	key, err := hex.DecodeString(raw)
	if !ok || identity.Parse(id) == "" || err != nil || len(key) != 32 {
		return
	}
	credentials.Lock()
	defer credentials.Unlock()
	if hmac.Equal(credentials.keys[id], key) {
		return
	}
	credentials.keys[id] = key
	path := keyPath(id)
	if path == "" || os.MkdirAll(filepath.Dir(path), 0700) != nil {
		return
	}
	temp, err := os.CreateTemp(filepath.Dir(path), ".lan-*")
	if err != nil {
		return
	}
	defer os.Remove(temp.Name())
	_, err = temp.Write(key)
	if temp.Close() == nil && err == nil {
		_ = os.Rename(temp.Name(), path)
	}
}

func lanKey(id string) []byte {
	credentials.Lock()
	defer credentials.Unlock()
	if key := credentials.keys[id]; key != nil {
		return key
	}
	key, err := os.ReadFile(keyPath(id))
	if err != nil || len(key) != 32 {
		return nil
	}
	credentials.keys[id] = key
	return key
}

func lanProof(key []byte, nonce string, req *http.Request) string {
	mac := hmac.New(sha256.New, key)
	io.WriteString(mac, nonce+"\n"+req.Method+"\n"+req.URL.RequestURI())
	return nonce + "/" + hex.EncodeToString(mac.Sum(nil))
}

// 旧版直接返回状态。新版每个请求先用只读状态取得独立挑战，不重试写操作。
func (t transport) lanRoundTrip(req *http.Request) (*http.Response, error) {
	host := req.URL.Host
	expected, protected := lanHosts.Load(host)
	status := req.Method == http.MethodGet && req.URL.RequestURI() == "/ota/status"
	if !protected && !status {
		return t.wifi.RoundTrip(req)
	}
	abort := func(err error) (*http.Response, error) {
		if req.Body != nil {
			req.Body.Close()
		}
		return nil, err
	}
	probe, err := http.NewRequestWithContext(req.Context(), http.MethodGet, req.URL.Scheme+"://"+host+"/ota/status", nil)
	if err != nil {
		return abort(err)
	}
	response, err := t.wifi.RoundTrip(probe)
	if err != nil {
		return abort(err)
	}
	if response.StatusCode != http.StatusUnauthorized {
		if !protected {
			return response, nil
		}
		response.Body.Close()
		return abort(errors.New("相框授权状态变化，请重新连接"))
	}
	response.Body.Close()
	id, nonce, ok := strings.Cut(response.Header.Get("X-Lumen-Challenge"), "/")
	raw, err := hex.DecodeString(nonce)
	if !ok || identity.Parse(id) == "" || err != nil || len(raw) != 16 {
		return abort(errors.New("局域网授权响应无效"))
	}
	if protected && expected != id && !status {
		return abort(errors.New("相框地址已变化，请重新连接"))
	}
	key := lanKey(id)
	if key == nil {
		return abort(errors.New("请先通过蓝牙连接这台相框，授权局域网访问"))
	}
	signed := req.Clone(req.Context())
	signed.Header.Set("X-Lumen-Auth", lanProof(key, nonce, req))
	response, err = t.wifi.RoundTrip(signed)
	if err == nil && status && response.StatusCode == http.StatusOK {
		lanHosts.Store(host, id)
	}
	return response, err
}
