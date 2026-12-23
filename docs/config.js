// API(Cloudflare Worker) 주소. 페이지를 Worker 와 같은 주소에서 열면 비워 둔다.
// 페이지를 다른 곳(예: GitHub Pages)에서 서빙할 때만 Worker 주소를 넣는다.
window.TCG_CONFIG = {
  workerUrl: '',
};
