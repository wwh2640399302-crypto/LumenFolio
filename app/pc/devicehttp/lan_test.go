package devicehttp

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 蓝牙下发密钥，局域网只收到一次性证明。每个请求均需新的挑战。
func TestLANAuthorization(t *testing.T) {
	const id = "11:22:33:44:55:66"
	key := strings.Repeat("k", 32)
	SetCredentialDirectory(t.TempDir())
	t.Cleanup(func() {
		credentials.Lock()
		delete(credentials.keys, id)
		credentials.dir = ""
		credentials.Unlock()
	})
	nonce := strings.Repeat("a", 32)
	writes := make(chan string, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proof := r.Header.Get("X-Lumen-Auth")
		if proof == "" {
			if r.Method != "GET" || r.URL.Path != "/ota/status" {
				t.Error("写操作在授权前发送")
			}
			w.Header().Set("X-Lumen-Challenge", id+"/"+nonce)
			w.WriteHeader(401)
			return
		}
		mac := hmac.New(sha256.New, []byte(key))
		io.WriteString(mac, nonce+"\n"+r.Method+"\n"+r.RequestURI)
		if proof != nonce+"/"+hex.EncodeToString(mac.Sum(nil)) {
			t.Error("请求证明不匹配")
		}
		nonce = strings.Repeat("b", 32)
		if r.Method == "POST" {
			data, _ := io.ReadAll(r.Body)
			writes <- string(data)
		}
		w.WriteHeader(200)
	}))
	defer server.Close()
	client := &http.Client{Transport: WithBluetooth(&http.Transport{})}
	defer client.CloseIdleConnections()
	status := server.URL + "/ota/status"
	if _, err := client.Get(status); err == nil {
		t.Fatal("应先配对")
	}
	rememberLANKey(id + "/" + hex.EncodeToString([]byte(key)))
	result, err := client.Get(status)
	if err != nil {
		t.Fatal(err)
	}
	result.Body.Close()
	defer lanHosts.Delete(result.Request.URL.Host)
	sent, err := client.Post(server.URL+"/widget?id=%E7%94%BB", "application/octet-stream", strings.NewReader("content"))
	if err != nil {
		t.Fatal(err)
	}
	sent.Body.Close()
	if len(writes) != 1 || <-writes != "content" {
		t.Fatal("正文必须完整且只送一次")
	}
}
