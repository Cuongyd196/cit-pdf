import { showLoader, hideLoader, showAlert } from '../ui.js';
import {
  downloadFile,
  formatBytes,
  readFileAsArrayBuffer,
  getPDFDocument,
} from '../utils/helpers.js';
import { createIcons, icons } from 'lucide';
import { PDFDocument } from 'pdf-lib';
import { originalDpi } from '../utils/page-dpi.js';
import { applyScannerEffect } from '../utils/image-effects.js';
import * as pdfjsLib from 'pdfjs-dist';
import type { ScanSettings } from '../types/scanner-effect-type.js';
import { t } from '../i18n/i18n';
import { loadPdfWithPasswordPrompt } from '../utils/password-prompt.js';
import '../utils/setup-pdf-worker.js';

let files: File[] = [];
let cachedBaselineData: ImageData | null = null;
let cachedBaselineWidth = 0;
let cachedBaselineHeight = 0;
/** Pixels per point of the preview. */
let previewScale = 1;
/** Counts preview renders, so a slow one does not replace a newer one. */
let previewRun = 0;
/** Until the slider is moved, every page keeps its own resolution. */
let keepOriginalResolution = true;
let pdfjsDoc: pdfjsLib.PDFDocumentProxy | null = null;

function getSettings(): ScanSettings {
  return {
    grayscale:
      (document.getElementById('setting-grayscale') as HTMLInputElement)
        ?.checked ?? false,
    border:
      (document.getElementById('setting-border') as HTMLInputElement)
        ?.checked ?? false,
    rotate: parseFloat(
      (document.getElementById('setting-rotate') as HTMLInputElement)?.value ??
        '0'
    ),
    rotateVariance: parseFloat(
      (document.getElementById('setting-rotate-variance') as HTMLInputElement)
        ?.value ?? '0'
    ),
    brightness: parseInt(
      (document.getElementById('setting-brightness') as HTMLInputElement)
        ?.value ?? '0'
    ),
    contrast: parseInt(
      (document.getElementById('setting-contrast') as HTMLInputElement)
        ?.value ?? '0'
    ),
    blur: parseFloat(
      (document.getElementById('setting-blur') as HTMLInputElement)?.value ??
        '0'
    ),
    noise: parseInt(
      (document.getElementById('setting-noise') as HTMLInputElement)?.value ??
        '0'
    ),
    yellowish: parseInt(
      (document.getElementById('setting-yellowish') as HTMLInputElement)
        ?.value ?? '0'
    ),
    resolution: parseInt(
      (document.getElementById('setting-resolution') as HTMLInputElement)
        ?.value ?? '300'
    ),
  };
}

const applyEffects = applyScannerEffect;

function updatePreview(): void {
  if (!cachedBaselineData) return;

  const previewCanvas = document.getElementById(
    'preview-canvas'
  ) as HTMLCanvasElement;
  if (!previewCanvas) return;

  const settings = getSettings();
  const baselineCopy = new ImageData(
    new Uint8ClampedArray(cachedBaselineData.data),
    cachedBaselineWidth,
    cachedBaselineHeight
  );

  applyEffects(
    baselineCopy,
    previewCanvas,
    settings,
    settings.rotate,
    previewScale
  );
}

/** Puts the slider back to the resolution the first page has in the file. */
async function showOriginalResolution(): Promise<void> {
  keepOriginalResolution = true;
  const slider = document.getElementById(
    'setting-resolution'
  ) as HTMLInputElement;
  const label = document.getElementById('resolution-value');
  const doc = pdfjsDoc;
  if (!doc) return;
  const dpi = await originalDpi(await doc.getPage(1));
  if (doc !== pdfjsDoc || !keepOriginalResolution) return;
  if (slider) slider.value = String(dpi);
  if (label) label.textContent = `Original (${dpi} DPI)`;
}

async function renderPreview(): Promise<void> {
  if (!pdfjsDoc) return;
  const run = ++previewRun;

  const page = await pdfjsDoc.getPage(1);
  const pageWidth = page.getViewport({ scale: 1 }).width;
  // One canvas pixel per screen pixel, unless the output will have fewer.
  const box = document.getElementById('preview-canvas')?.parentElement;
  const shownWidth = (box?.clientWidth || 800) * (window.devicePixelRatio || 1);
  const scale = Math.min(
    Math.max(1, shownWidth / pageWidth),
    getSettings().resolution / 72
  );
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d')!;
  canvas.width = viewport.width;
  canvas.height = viewport.height;

  await page.render({ canvasContext: ctx, viewport, canvas }).promise;
  if (run !== previewRun || !pdfjsDoc) return;

  cachedBaselineData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  cachedBaselineWidth = canvas.width;
  cachedBaselineHeight = canvas.height;
  previewScale = scale;

  updatePreview();
}

const updateUI = () => {
  const fileDisplayArea = document.getElementById('file-display-area');
  const optionsPanel = document.getElementById('options-panel');

  if (!fileDisplayArea || !optionsPanel) return;

  fileDisplayArea.innerHTML = '';

  if (files.length > 0) {
    optionsPanel.classList.remove('hidden');

    files.forEach((file) => {
      const fileDiv = document.createElement('div');
      fileDiv.className =
        'flex items-center justify-between bg-gray-700 p-3 rounded-lg text-sm';

      const infoContainer = document.createElement('div');
      infoContainer.className = 'flex flex-col overflow-hidden';

      const nameSpan = document.createElement('div');
      nameSpan.className = 'truncate font-medium text-gray-200 text-sm mb-1';
      nameSpan.textContent = file.name;

      const metaSpan = document.createElement('div');
      metaSpan.className = 'text-xs text-gray-400';
      metaSpan.textContent = `${formatBytes(file.size)} • ${t('common.loadingPageCount')}`;

      infoContainer.append(nameSpan, metaSpan);

      const removeBtn = document.createElement('button');
      removeBtn.className =
        'ml-4 text-red-400 hover:text-red-300 flex-shrink-0';
      removeBtn.innerHTML = '<i data-lucide="trash-2" class="w-4 h-4"></i>';
      removeBtn.onclick = () => {
        files = [];
        pdfjsDoc = null;
        cachedBaselineData = null;
        updateUI();
      };

      fileDiv.append(infoContainer, removeBtn);
      fileDisplayArea.appendChild(fileDiv);

      readFileAsArrayBuffer(file)
        .then((buffer: ArrayBuffer) => {
          return getPDFDocument(buffer).promise;
        })
        .then((pdf: pdfjsLib.PDFDocumentProxy) => {
          metaSpan.textContent = `${formatBytes(file.size)} • ${pdf.numPages} ${pdf.numPages !== 1 ? t('common.pages') : t('common.page')}`;
        })
        .catch(() => {
          metaSpan.textContent = formatBytes(file.size);
        });
    });

    createIcons({ icons });
  } else {
    optionsPanel.classList.add('hidden');
  }
};

const resetState = () => {
  files = [];
  pdfjsDoc = null;
  cachedBaselineData = null;
  const fileInput = document.getElementById('file-input') as HTMLInputElement;
  if (fileInput) fileInput.value = '';
  updateUI();
};

async function processAllPages(): Promise<void> {
  if (files.length === 0) {
    showAlert('No File', 'Please upload a PDF file first.');
    return;
  }

  showLoader('Applying scanner effect...');

  try {
    const settings = getSettings();
    const pdfBytes = (await readFileAsArrayBuffer(files[0])) as ArrayBuffer;
    const doc = await getPDFDocument({ data: pdfBytes }).promise;
    const newPdfDoc = await PDFDocument.create();

    for (let i = 1; i <= doc.numPages; i++) {
      showLoader(`Processing page ${i} of ${doc.numPages}...`);

      const page = await doc.getPage(i);
      const dpiScale =
        (keepOriginalResolution
          ? await originalDpi(page)
          : settings.resolution) / 72;
      const viewport = page.getViewport({ scale: dpiScale });
      const renderCanvas = document.createElement('canvas');
      const renderCtx = renderCanvas.getContext('2d')!;
      renderCanvas.width = viewport.width;
      renderCanvas.height = viewport.height;

      await page.render({
        canvasContext: renderCtx,
        viewport,
        canvas: renderCanvas,
      }).promise;

      const baseData = renderCtx.getImageData(
        0,
        0,
        renderCanvas.width,
        renderCanvas.height
      );
      const baselineCopy = new ImageData(
        new Uint8ClampedArray(baseData.data),
        baseData.width,
        baseData.height
      );

      const outputCanvas = document.createElement('canvas');
      const pageRotation =
        settings.rotate +
        (settings.rotateVariance > 0
          ? (Math.random() - 0.5) * 2 * settings.rotateVariance
          : 0);

      applyEffects(
        baselineCopy,
        outputCanvas,
        settings,
        pageRotation,
        dpiScale
      );

      const jpegBlob = await new Promise<Blob | null>((resolve) =>
        outputCanvas.toBlob(resolve, 'image/jpeg', 0.92)
      );

      if (jpegBlob) {
        const jpegBytes = await jpegBlob.arrayBuffer();
        const jpegImage = await newPdfDoc.embedJpg(jpegBytes);
        // Back to points, so the page keeps its paper size.
        const width = outputCanvas.width / dpiScale;
        const height = outputCanvas.height / dpiScale;
        const newPage = newPdfDoc.addPage([width, height]);
        newPage.drawImage(jpegImage, {
          x: 0,
          y: 0,
          width,
          height,
        });
      }
    }

    const resultBytes = await newPdfDoc.save();
    downloadFile(
      new Blob([new Uint8Array(resultBytes)], { type: 'application/pdf' }),
      files[0]?.name || 'document.pdf'
    );
    showAlert(
      'Success',
      'Scanner effect applied successfully!',
      'success',
      () => {
        resetState();
      }
    );
  } catch (e) {
    console.error(e);
    showAlert(
      'Error',
      'Failed to apply scanner effect. The file might be corrupted.'
    );
  } finally {
    hideLoader();
  }
}

const sliderDefaults: {
  id: string;
  display: string;
  suffix: string;
  defaultValue: string;
}[] = [
  {
    id: 'setting-rotate',
    display: 'rotate-value',
    suffix: '°',
    defaultValue: '0',
  },
  {
    id: 'setting-rotate-variance',
    display: 'rotate-variance-value',
    suffix: '°',
    defaultValue: '0',
  },
  {
    id: 'setting-brightness',
    display: 'brightness-value',
    suffix: '',
    defaultValue: '0',
  },
  {
    id: 'setting-contrast',
    display: 'contrast-value',
    suffix: '',
    defaultValue: '0',
  },
  {
    id: 'setting-blur',
    display: 'blur-value',
    suffix: 'px',
    defaultValue: '0',
  },
  {
    id: 'setting-noise',
    display: 'noise-value',
    suffix: '',
    defaultValue: '0',
  },
  {
    id: 'setting-yellowish',
    display: 'yellowish-value',
    suffix: '',
    defaultValue: '0',
  },
  {
    id: 'setting-resolution',
    display: 'resolution-value',
    suffix: ' DPI',
    defaultValue: '300',
  },
];

function resetSettings(): void {
  sliderDefaults.forEach(({ id, display, suffix, defaultValue }) => {
    const slider = document.getElementById(id) as HTMLInputElement;
    const label = document.getElementById(display);
    if (slider) slider.value = defaultValue;
    if (label) label.textContent = defaultValue + suffix;
  });

  const grayscale = document.getElementById(
    'setting-grayscale'
  ) as HTMLInputElement;
  const border = document.getElementById('setting-border') as HTMLInputElement;
  if (grayscale) grayscale.checked = false;
  if (border) border.checked = false;

  void showOriginalResolution().then(renderPreview).catch(console.error);
}

function setupSettingsListeners(): void {
  sliderDefaults.forEach(({ id, display, suffix }) => {
    const slider = document.getElementById(id) as HTMLInputElement;
    const label = document.getElementById(display);
    if (slider && label) {
      slider.addEventListener('input', () => {
        label.textContent = slider.value + suffix;
        if (id === 'setting-resolution') {
          keepOriginalResolution = false;
        } else {
          updatePreview();
        }
      });
      if (id === 'setting-resolution') {
        slider.addEventListener('change', () => {
          void renderPreview().catch(console.error);
        });
      }
    }
  });

  const toggleIds = ['setting-grayscale', 'setting-border'];
  toggleIds.forEach((id) => {
    const toggle = document.getElementById(id) as HTMLInputElement;
    if (toggle) {
      toggle.addEventListener('change', updatePreview);
    }
  });

  const resetBtn = document.getElementById('reset-settings-btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', resetSettings);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const fileInput = document.getElementById('file-input') as HTMLInputElement;
  const dropZone = document.getElementById('drop-zone');
  const processBtn = document.getElementById('process-btn');
  const backBtn = document.getElementById('back-to-tools');

  if (backBtn) {
    backBtn.addEventListener('click', () => {
      window.location.href = import.meta.env.BASE_URL;
    });
  }

  const handleFileSelect = async (newFiles: FileList | null) => {
    if (!newFiles || newFiles.length === 0) return;
    const validFiles = Array.from(newFiles).filter(
      (file) => file.type === 'application/pdf'
    );

    if (validFiles.length === 0) {
      showAlert('Invalid File', 'Please upload a PDF file.');
      return;
    }

    try {
      const result = await loadPdfWithPasswordPrompt(validFiles[0]);
      if (!result) return;
      showLoader('Loading preview...');
      files = [result.file];
      updateUI();
      pdfjsDoc = result.pdf;
      await showOriginalResolution();
      await renderPreview();
    } catch (e) {
      console.error(e);
      showAlert('Error', 'Failed to load PDF for preview.');
    } finally {
      hideLoader();
    }
  };

  if (fileInput && dropZone) {
    fileInput.addEventListener('change', (e) => {
      handleFileSelect((e.target as HTMLInputElement).files);
    });

    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('bg-gray-700');
    });

    dropZone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dropZone.classList.remove('bg-gray-700');
    });

    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('bg-gray-700');
      handleFileSelect(e.dataTransfer?.files ?? null);
    });

    fileInput.addEventListener('click', () => {
      fileInput.value = '';
    });
  }

  if (processBtn) {
    processBtn.addEventListener('click', processAllPages);
  }

  setupSettingsListeners();
});
