import html2canvas from 'html2canvas';
import { jsPDF } from 'jspdf';
import { useAppStore } from '../app/store.js';

let isPrintInProgress = false;

export function isAndroidCompanionApp(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).AndroidBridge);
}

export function isLegacyAndroidCompanionApp(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as any).AndroidBridge;
  return Boolean(bridge && typeof bridge.saveBase64Pdf !== 'function');
}

/**
 * Universal print trigger for both desktop browsers and Android WebView / Companion App.
 * Waits for layout/fonts to settle, guards against double-triggers, and restores document.title cleanly.
 */
export function triggerNativePrint(documentTitle?: string): boolean {
  if (isPrintInProgress) {
    return false;
  }
  isPrintInProgress = true;

  const originalTitle = document.title;
  if (documentTitle) {
    document.title = documentTitle;
  }

  let restored = false;
  const restoreTitleAndUnlock = () => {
    if (restored) return;
    restored = true;
    isPrintInProgress = false;
    if (documentTitle) {
      document.title = originalTitle;
    }
    window.removeEventListener('afterprint', restoreTitleAndUnlock);
  };

  window.addEventListener('afterprint', restoreTitleAndUnlock);
  setTimeout(restoreTitleAndUnlock, 15000);

  const invoke = () => {
    const androidBridge = (window as any).AndroidBridge;
    if (androidBridge && typeof androidBridge.printWithTitle === 'function') {
      androidBridge.printWithTitle(documentTitle || document.title || '');
      setTimeout(restoreTitleAndUnlock, 1500);
      return;
    }
    if (androidBridge && typeof androidBridge.print === 'function') {
      androidBridge.print();
      setTimeout(restoreTitleAndUnlock, 1500);
      return;
    }

    try {
      window.print();
    } catch (err) {
      console.warn('Native window.print() failed:', err);
      restoreTitleAndUnlock();
      throw err;
    }
  };

  // Defer one frame so React DOM and print styles finish committing before Chromium rasterizes
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      setTimeout(invoke, 60);
    });
  } else {
    invoke();
  }
  return true;
}

async function renderElementToCanvas(element: HTMLElement): Promise<HTMLCanvasElement> {
  const captureWidth = Math.max(element.scrollWidth, 820);
  return html2canvas(element, {
    scale: 2,
    useCORS: true,
    logging: false,
    backgroundColor: '#ffffff',
    windowWidth: captureWidth,
    onclone: (clonedDoc, clonedEl) => {
      if (clonedEl instanceof HTMLElement) {
        clonedEl.style.width = `${captureWidth}px`;
        clonedEl.style.maxWidth = 'none';
        clonedEl.style.padding = '24px';
        clonedEl.style.margin = '0';
        clonedEl.style.borderRadius = '0';
        clonedEl.style.boxShadow = 'none';
        clonedEl.style.overflow = 'visible';
      }
      if (clonedDoc?.body) {
        clonedDoc.body.style.width = `${captureWidth}px`;
        clonedDoc.body.style.overflow = 'visible';
      }
    },
  });
}

function buildMultiPageA4Pdf(canvas: HTMLCanvasElement): jsPDF {
  const imgData = canvas.toDataURL('image/jpeg', 0.96);
  const pdf = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pdfWidth = pdf.internal.pageSize.getWidth();
  const pdfHeight = (canvas.height * pdfWidth) / canvas.width;
  const pageHeight = pdf.internal.pageSize.getHeight();

  if (pdfHeight <= pageHeight) {
    pdf.addImage(imgData, 'JPEG', 0, 0, pdfWidth, pdfHeight);
  } else {
    let heightLeft = pdfHeight;
    let position = 0;

    pdf.addImage(imgData, 'JPEG', 0, position, pdfWidth, pdfHeight);
    heightLeft -= pageHeight;

    while (heightLeft > 0) {
      position -= pageHeight;
      pdf.addPage();
      pdf.addImage(imgData, 'JPEG', 0, position, pdfWidth, pdfHeight);
      heightLeft -= pageHeight;
    }
  }

  return pdf;
}

async function exportPdfViaServerUrl(base64: string, safeName: string): Promise<boolean> {
  try {
    const { authToken: token, currentTenant } = useAppStore.getState();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (currentTenant?.id && currentTenant.id !== 'platform') {
      headers['X-Tenant-Id'] = currentTenant.id;
    }
    const res = await fetch('/api/pdf-export', {
      method: 'POST',
      headers,
      body: JSON.stringify({ fileName: safeName, base64Data: base64 }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    if (!data?.downloadUrl) return false;

    const a = document.createElement('a');
    a.href = data.downloadUrl;
    a.download = safeName;
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  } catch {
    return false;
  }
}

async function savePdfSafely(pdf: jsPDF, safeName: string): Promise<void> {
  const androidBridge = (window as any).AndroidBridge;
  const dataUri = pdf.output('datauristring');
  const base64 = dataUri.split(',')[1] || '';

  if (androidBridge && typeof androidBridge.saveBase64Pdf === 'function') {
    if (base64) {
      androidBridge.saveBase64Pdf(base64, safeName);
      return;
    }
  }

  // Legacy Android APK (< 1.0.4) crashes on blob: downloads in DownloadListener;
  // route through an authenticated HTTPS endpoint so Android OS handles it cleanly.
  if (androidBridge && base64) {
    const ok = await exportPdfViaServerUrl(base64, safeName);
    if (ok) return;
  }

  pdf.save(safeName);
}

/**
 * Generates an A4 PDF from a DOM element and triggers direct file download.
 * Works reliably on Android WebView (all APK versions), iOS Safari, PWA, and desktop browsers.
 */
export async function downloadElementAsPdf(
  element: HTMLElement,
  fileName: string
): Promise<void> {
  const safeName = fileName.endsWith('.pdf') ? fileName : `${fileName}.pdf`;
  const canvas = await renderElementToCanvas(element);
  const pdf = buildMultiPageA4Pdf(canvas);
  await savePdfSafely(pdf, safeName);
}

/**
 * Generates a PDF and opens the native mobile share sheet (WhatsApp, Drive, Print, etc.).
 * Falls back to direct PDF download if Web Share API is not supported.
 */
export async function shareElementAsPdf(
  element: HTMLElement,
  fileName: string,
  shareTitle: string,
  shareText?: string
): Promise<void> {
  const safeName = fileName.endsWith('.pdf') ? fileName : `${fileName}.pdf`;
  const canvas = await renderElementToCanvas(element);
  const pdf = buildMultiPageA4Pdf(canvas);

  const androidBridge = (window as any).AndroidBridge;
  if (androidBridge && typeof androidBridge.shareBase64Pdf === 'function') {
    const dataUri = pdf.output('datauristring');
    const base64 = dataUri.split(',')[1] || '';
    if (base64) {
      androidBridge.shareBase64Pdf(base64, safeName, shareTitle);
      return;
    }
  }

  const pdfBlob = pdf.output('blob');
  const pdfFile = new File([pdfBlob], safeName, { type: 'application/pdf' });

  if (navigator.canShare && navigator.canShare({ files: [pdfFile] })) {
    try {
      await navigator.share({
        files: [pdfFile],
        title: shareTitle,
        text: shareText || shareTitle,
      });
      return;
    } catch (err: any) {
      if (err.name === 'AbortError') return;
      console.warn('Share failed, falling back to download:', err);
    }
  }

  await savePdfSafely(pdf, safeName);
}
