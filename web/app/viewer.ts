import { byId } from './dom.js';

export function connectViewer(imageId: string, errorId: string) {
  const image = byId<HTMLImageElement>(imageId);
  const error = byId(errorId);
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
    show(avif: Blob | Uint8Array<ArrayBuffer>) {
      clear();
      url = URL.createObjectURL(avif instanceof Blob ? avif : new Blob([avif], { type: 'image/avif' }));
      image.src = url;
      image.hidden = false;
    },
    clear,
  };
}
