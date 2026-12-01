import html2canvas from 'html2canvas';
import { jsPDF } from 'jspdf';

let isPrintInProgress = false;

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

function savePdfSafely(pdf: jsPDF, safeName: string): void {
  const androidBridge = (window as any).AndroidBridge;
  if (androidBridge && typeof androidBridge.saveBase64Pdf === 'function') {
    const dataUri = pdf.output('datauristring');
    const base64 = dataUri.split(',')[1] || '';
    if (base64) {
      androidBridge.saveBase64Pdf(base64, safeName);
      return;
    }
  }
  pdf.save(safeName);
}

/**
 * Generates an A4 PDF from a DOM element and triggers direct file download.
 * Works reliably on Android WebView, iOS Safari, PWA, and desktop browsers.
 */
export async function downloadElementAsPdf(
  element: HTMLElement,
  fileName: string
): Promise<void> {
  const safeName = fileName.endsWith('.pdf') ? fileName : `${fileName}.pdf`;

  const canvas = await html2canvas(element, {
    scale: 2,
    useCORS: true,
    logging: false,
    backgroundColor: '#ffffff',
    windowWidth: element.scrollWidth,
  });

  const pdf = buildMultiPageA4Pdf(canvas);
  savePdfSafely(pdf, safeName);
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

  const canvas = await html2canvas(element, {
    scale: 2,
    useCORS: true,
    logging: false,
    backgroundColor: '#ffffff',
    windowWidth: element.scrollWidth,
  });

  const pdf = buildMultiPageA4Pdf(canvas);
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
      if (err.name === 'AbortError') return; // User closed share sheet
      console.warn('Share failed, falling back to download:', err);
    }
  }

  // Fallback: direct download (AndroidBridge-safe)
  savePdfSafely(pdf, safeName);
}
