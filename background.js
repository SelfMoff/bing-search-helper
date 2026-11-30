// 后台只做一件事：点扩展图标时打开任务面板（独立小窗口）。
// 真正的任务循环跑在 panel.html 里，所以关掉这里不会打断任务。

const PANEL_URL = chrome.runtime.getURL('panel.html');

async function openPanel() {
  const { panelWindowId } = await chrome.storage.session.get({ panelWindowId: null });

  if (panelWindowId != null) {
    try {
      await chrome.windows.get(panelWindowId);          // 窗口还在
      await chrome.windows.update(panelWindowId, { focused: true, drawAttention: true });
      return;
    } catch (_) {
      // 窗口已经被关了，走下面新建
    }
  }

  const win = await chrome.windows.create({
    url: PANEL_URL,
    type: 'popup',
    width: 340,
    height: 540,
    focused: true,
  });
  await chrome.storage.session.set({ panelWindowId: win.id });
}

chrome.action.onClicked.addListener(() => {
  openPanel().catch((err) => console.error('[bing-helper] 打开面板失败', err));
});

chrome.windows.onRemoved.addListener(async (id) => {
  const { panelWindowId } = await chrome.storage.session.get({ panelWindowId: null });
  if (panelWindowId === id) {
    await chrome.storage.session.remove('panelWindowId');
  }
});

// 首次安装时把面板直接打开，省得用户找图标。
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    openPanel().catch(() => {});
  }
});
