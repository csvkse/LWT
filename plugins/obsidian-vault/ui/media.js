// 图片灯箱（缩放 50%-500% + 拖拽平移）与 PDF / 音视频附件内嵌预览控制器（零额外依赖）。

export function createLightboxController({ modal, stage, img, titleEl, downloadEl, zoomEl, onClose }) {
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let dragging = false;
  let start = null;

  function apply() {
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    if (zoomEl) zoomEl.textContent = `${Math.round(scale * 100)}%`;
  }

  function reset() {
    scale = 1;
    tx = 0;
    ty = 0;
    apply();
  }

  function open(src, alt = '') {
    img.src = src;
    img.alt = alt;
    titleEl.textContent = alt || src.split('/').pop() || '图片预览';
    if (downloadEl) downloadEl.href = src;
    reset();
    modal.classList.remove('hidden');
  }

  function close() {
    modal.classList.add('hidden');
    img.src = '';
    if (typeof onClose === 'function') onClose();
  }

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    scale = Math.max(0.4, Math.min(6, scale * factor));
    apply();
  }, { passive: false });

  stage.addEventListener('pointerdown', (e) => {
    if (e.target !== img) return;
    dragging = true;
    start = { x: e.clientX - tx, y: e.clientY - ty };
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener('pointermove', (e) => {
    if (!dragging || !start) return;
    tx = e.clientX - start.x;
    ty = e.clientY - start.y;
    apply();
  });
  stage.addEventListener('pointerup', () => { dragging = false; start = null; });
  stage.addEventListener('dblclick', reset);

  return {
    open,
    close,
    zoomIn: () => { scale = Math.min(6, scale * 1.25); apply(); },
    zoomOut: () => { scale = Math.max(0.4, scale / 1.25); apply(); },
    reset,
  };
}

export function isPreviewableMedia(target) {
  return /\.(pdf|mp3|wav|ogg|m4a|mp4|webm)$/i.test(String(target || ''));
}

export function openMediaModal({ modal, body, titleEl, downloadEl, src, name }) {
  titleEl.textContent = name || '附件预览';
  if (downloadEl) downloadEl.href = src;
  body.innerHTML = '';
  const lower = String(name || src).toLowerCase();
  if (/\.pdf($|\?)/.test(lower)) {
    const iframe = document.createElement('iframe');
    iframe.src = src;
    iframe.className = 'media-pdf-frame';
    body.appendChild(iframe);
  } else if (/\.(mp4|webm)($|\?)/.test(lower)) {
    const video = document.createElement('video');
    video.src = src;
    video.controls = true;
    video.className = 'media-video';
    body.appendChild(video);
  } else {
    const audio = document.createElement('audio');
    audio.src = src;
    audio.controls = true;
    audio.style.width = '100%';
    body.appendChild(audio);
  }
  modal.classList.remove('hidden');
}
