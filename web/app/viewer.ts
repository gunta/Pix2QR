import { byId } from './dom.js';

export function connectViewer(imageId: string, errorId: string) {
  const image = byId<HTMLImageElement>(imageId);
  const error = byId(errorId);
  let url: string | undefined;
  let mountedSvg: SVGSVGElement | undefined;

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
    mountedSvg?.remove();
    mountedSvg = undefined;
  };
  return {
    show(photo: Blob | Uint8Array) {
      clear();
      url = URL.createObjectURL(photo instanceof Blob ? photo
        : new Blob([photo as Uint8Array<ArrayBuffer>], { type: 'image/avif' }));
      image.src = url;
      image.hidden = false;
    },
    showSvg(svg: SVGSVGElement) {
      clear();
      image.after(svg);
      mountedSvg = svg;
    },
    clear,
  };
}
