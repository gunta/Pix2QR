import { byId } from './dom.js';

export function connectViewer() {
  const image = byId<HTMLImageElement>('avif-preview');
  const error = byId('preview-error');
  let url: string | undefined;

  image.addEventListener('error', () => {
    if (!url) return;
    image.hidden = true;
    error.hidden = false;
  });

  const clear = () => {
    image.hidden = true;
    image.removeAttribute('src');
    error.hidden = true;
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  };
  return {
    show(avif: Uint8Array<ArrayBuffer>) {
      clear();
      url = URL.createObjectURL(new Blob([avif], { type: 'image/avif' }));
      image.src = url;
      image.hidden = false;
    },
    clear,
  };
}
