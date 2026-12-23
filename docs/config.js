// 실시간 가격을 받아올 Cloudflare Worker 주소.
// Worker 를 배포한 뒤 받은 주소를 넣는다. 예: 'https://tcg.내계정.workers.dev'
// 비워 두면 카드 목록을 만들 때 저장한 가격만 보여준다.
window.TCG_CONFIG = {
  workerUrl: 'https://tcg.jhobby.workers.dev',
};
