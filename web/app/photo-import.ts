import type { Rgba } from '../../sdk/src/index.js';
import { byId } from './dom.js';
import type { Message } from './i18n.js';

/**
 * Longest edge handed to the encoder. The canvas only bounds memory; the
 * library downscales to its reference size with Lanczos3.
 */
export const SOURCE_EDGE = 1536;

function resize(
  source: CanvasImageSource, width: number, height: number, maxEdge: number,
): ImageData {
  if (width < 1 || height < 1) throw new Error('Empty image');
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable');
  context.imageSmoothingQuality = 'high';
  try {
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function readPhoto(blob: Blob, maxEdge: number, signal: AbortSignal): Promise<ImageData> {
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  try {
    signal.throwIfAborted();
    return resize(bitmap, bitmap.width, bitmap.height, maxEdge);
  } finally {
    bitmap.close();
  }
}

export function clipboardImage(data: DataTransfer | null): File | undefined {
  return Array.from(data?.items ?? [])
    .find(item => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile() ??
    Array.from(data?.files ?? []).find(file => file.type.startsWith('image/'));
}

export function connectPhotoImport(
  maxEdge: number,
  onPhoto: (source: Blob | Rgba) => void,
  report: (message: Message | null) => void,
  isActive: () => boolean,
): () => void {
  const input = byId<HTMLInputElement>('file-input');
  const dropZone = byId('drop-zone');
  const fileButton = byId<HTMLButtonElement>('select-file');
  const cameraButton = byId<HTMLButtonElement>('open-camera');
  const cameraPanel = byId('camera-panel');
  const video = byId<HTMLVideoElement>('camera-preview');
  const takeButton = byId<HTMLButtonElement>('take-photo');
  let cameraAction = 0;
  let clipboardAction = 0;
  let cameraStream: MediaStream | undefined;

  const cancel = () => {
    cameraAction++;
    clipboardAction++;
    cameraStream?.getTracks().forEach(track => track.stop());
    cameraStream = undefined;
    video.srcObject = null;
    cameraPanel.hidden = true;
    takeButton.disabled = true;
    cameraButton.disabled = false;
    dropZone.classList.remove('dragging');
  };
  const submit = (source: Blob | Rgba) => {
    cancel();
    onPhoto(source);
  };

  fileButton.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = '';
    if (file && isActive()) submit(file);
  });

  dropZone.addEventListener('dragover', event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    dropZone.classList.add('dragging');
  });
  dropZone.addEventListener('dragleave', event => {
    if (!(event.relatedTarget instanceof Node) || !dropZone.contains(event.relatedTarget)) {
      dropZone.classList.remove('dragging');
    }
  });
  dropZone.addEventListener('drop', event => {
    event.preventDefault();
    dropZone.classList.remove('dragging');
    const files = Array.from(event.dataTransfer?.files ?? []);
    const file = files.find(candidate => candidate.type.startsWith('image/')) ?? files[0];
    if (file && isActive()) submit(file);
  });

  document.addEventListener('paste', event => {
    if (!isActive()) return;
    const image = clipboardImage(event.clipboardData);
    if (!image) return;
    event.preventDefault();
    submit(image);
  });

  byId('paste-photo').addEventListener('click', async () => {
    if (!isActive()) return;
    if (!navigator.clipboard?.read) {
      report('pasteHint');
      return;
    }
    const pending = ++clipboardAction;
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const mime = item.types.find(type => type.startsWith('image/'));
        if (!mime) continue;
        const image = await item.getType(mime);
        if (pending === clipboardAction && isActive()) submit(image);
        return;
      }
      if (pending === clipboardAction && isActive()) report('noClipboardImage');
    } catch {
      if (pending === clipboardAction && isActive()) report('pasteHint');
    }
  });

  cameraButton.addEventListener('click', async () => {
    cancel();
    const pending = cameraAction;
    cameraButton.disabled = true;
    cameraPanel.hidden = false;
    byId<HTMLButtonElement>('close-camera').focus();
    report('cameraStarting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } }, audio: false,
      });
      if (pending !== cameraAction || !isActive()) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      cameraStream = stream;
      video.srcObject = stream;
      await video.play();
      if (pending !== cameraAction || !isActive()) return;
      takeButton.disabled = false;
      takeButton.focus();
      report(null);
    } catch {
      if (pending !== cameraAction || !isActive()) return;
      cancel();
      cameraButton.focus();
      report('cameraFailed');
    }
  });

  takeButton.addEventListener('click', () => {
    try {
      submit(resize(video, video.videoWidth, video.videoHeight, maxEdge));
    } catch {
      cancel();
      cameraButton.focus();
      report('importFailed');
    }
  });
  byId('close-camera').addEventListener('click', () => {
    cancel();
    cameraButton.focus();
    report(null);
  });
  return cancel;
}
