/**
 * SANY LOGISTIC SYSTEM
 * FRONTEND v3.3.3
 * Batch Processing + IndexedDB
 * QC-style per-file attachment upload for Self Pickup + DO Balik
 */

// ==================================================
// 1. KONFIGURASI
// ==================================================

const APPS_SCRIPT_URL =
  "https://script.google.com/macros/s/AKfycbzTJ49IkTUY5jvLxD2tvGrZKEAKjDfVNlAEi8xbeMptxy5UxLHFPqQDs8vhi2MdDjDQ/exec";

// Menu v3.2.0. ID empat batch lama dipertahankan agar data IndexedDB
// existing tetap terbaca. Dua menu Arsip memakai key baru yang terpisah.
const menus = [
  { id: "regular", title: "Administrasi DO Regular" },
  { id: "trucking", title: "Administrasi DO Trucking" },
  { id: "selfpickup", title: "Administrasi Self Pickup" },
  { id: "return-regular", title: "Return DO Regular Handover" },
  { id: "return-trucking", title: "Return DO Trucking Handover" },
  { id: "return-regular-arsip", title: "Return DO Regular Arsip" },
  { id: "return-trucking-arsip", title: "Return DO Trucking Arsip" },
  { id: "do-balik-dokumentasi", title: "Dokumentasi DO Balik" }
];

const BATCH_MENUS = [
  "regular",
  "trucking",
  "return-regular",
  "return-trucking",
  "return-regular-arsip",
  "return-trucking-arsip"
];

const DB_NAME = "SANY_LOGISTIC_BATCH";
const DB_VERSION = 2;
const DB_STORE = "batches";

const MAX_ATTACHMENTS = 10;
const MAX_FILE_SIZE = 5 * 1024 * 1024;
const MAX_TOTAL_SIZE = 20 * 1024 * 1024;

const ALLOWED_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf"
];


// ==================================================
// 2. GLOBAL STATE
// ==================================================

let scanner = null;
let inputMethod = "MANUAL";
let selectedAttachments = [];
let currentUser = null;
let currentMenu = null;
let currentStep = "scan";
let cameraStarting = false;
let qrCameraId = null;
let submitting = false;

let batchDatabase = null;
let activeBatch = null;
let batchSaving = false;

const main = document.querySelector("main");

if (!main) {
  throw new Error("Elemen main tidak ditemukan.");
}

const originalDashboard = main.innerHTML;

const auth = firebase.auth();
const googleProvider = new firebase.auth.GoogleAuthProvider();

googleProvider.setCustomParameters({
  prompt: "select_account"
});


// ==================================================
// 3. ID BATCH
// ==================================================

function createBatchId() {
  return "SANY-" +
    Date.now().toString(36).toUpperCase() +
    "-" +
    Math.random().toString(36).slice(2, 8).toUpperCase();
}


// ==================================================
// 4. KOMUNIKASI APPS SCRIPT
// ==================================================

function isTrustedAppsScriptOrigin(origin) {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:') return false;
    const hostname = parsed.hostname.toLowerCase();
    return hostname === 'script.google.com' ||
      hostname === 'googleusercontent.com' ||
      hostname.endsWith('.googleusercontent.com');
  } catch (_) {
    return false;
  }
}

function callAppsScript(payload) {
  const callStartedAt = performance.now();
  return new Promise((resolve, reject) => {
    const requestId = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2);
    const timing = {
      payloadBuildMs: 0,
      payloadBytes: 0,
      iframeSetupMs: 0,
      formSubmitCallMs: 0,
      submitToMessageMs: 0,
      messageParseMs: 0,
      totalMs: 0
    };
    const payloadStartedAt = performance.now();
    const requestPayload = { ...payload, requestId };
    const serializedPayload = JSON.stringify(requestPayload);
    timing.payloadBuildMs = Math.round(performance.now() - payloadStartedAt);
    timing.payloadBytes = new Blob([serializedPayload]).size;

    const iframe = document.createElement('iframe');
    const form = document.createElement('form');
    const input = document.createElement('input');
    const frameName = 'sany_api_' + requestId;
    let completed = false;
    let timeoutId = null;
    let submittedAt = null;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      if (form.parentNode) form.remove();
      if (iframe.parentNode) iframe.remove();
      if (timeoutId) clearTimeout(timeoutId);
    };
    const finish = (callback, value) => {
      if (completed) return;
      completed = true;
      timing.totalMs = Math.round(performance.now() - callStartedAt);
      cleanup();
      if (value && typeof value === 'object') value.__clientTransport = { ...timing };
      callback(value);
    };
    const onMessage = event => {
      if (!isTrustedAppsScriptOrigin(event.origin)) return;
      if (submittedAt !== null) timing.submitToMessageMs = Math.round(performance.now() - submittedAt);
      const parseStartedAt = performance.now();
      let result = event.data;
      if (typeof result === 'string') {
        try { result = JSON.parse(result); }
        catch (_) {
          timing.messageParseMs = Math.round(performance.now() - parseStartedAt);
          return;
        }
      }
      timing.messageParseMs = Math.round(performance.now() - parseStartedAt);
      if (!result || result.requestId !== requestId) return;
      finish(resolve, result);
    };

    try {
      iframe.name = frameName;
      iframe.title = 'SANY Logistic API';
      iframe.style.display = 'none';
      form.method = 'POST';
      form.action = APPS_SCRIPT_URL;
      form.target = frameName;
      form.enctype = 'application/x-www-form-urlencoded';
      form.style.display = 'none';
      input.type = 'hidden';
      input.name = 'payload';
      input.value = serializedPayload;
      form.appendChild(input);

      const setupStartedAt = performance.now();
      window.addEventListener('message', onMessage);
      document.body.append(iframe, form);
      timing.iframeSetupMs = Math.round(performance.now() - setupStartedAt);

      timeoutId = window.setTimeout(() => {
        finish(reject, new Error('Server tidak memberikan respons. Periksa koneksi dan status transaksi sebelum mencoba ulang.'));
      }, 240000);

      submittedAt = performance.now();
      const submitStartedAt = performance.now();
      form.submit();
      timing.formSubmitCallMs = Math.round(performance.now() - submitStartedAt);
    } catch (error) {
      finish(reject, error);
    }
  });
}


// ==================================================
// 5. DATABASE LOKAL INDEXEDDB
// ==================================================

function openBatchDatabase() {

  if (batchDatabase) {
    return Promise.resolve(batchDatabase);
  }

  if (!window.indexedDB) {
    return Promise.reject(
      new Error("Browser tidak mendukung IndexedDB.")
    );
  }

  return new Promise((resolve, reject) => {

    const request = indexedDB.open(
      DB_NAME,
      DB_VERSION
    );

    request.onupgradeneeded = event => {

      const db = event.target.result;

      if (!db.objectStoreNames.contains(DB_STORE)) {

        const store = db.createObjectStore(
          DB_STORE,
          { keyPath: "menu" }
        );

        store.createIndex(
          "updatedAt",
          "updatedAt",
          { unique: false }
        );
      }

      // New QC-style attachment stores. Existing batches store and rows are preserved.
      if (!db.objectStoreNames.contains("attachmentDrafts")) {
        const drafts = db.createObjectStore("attachmentDrafts", { keyPath: "draftId" });
        drafts.createIndex("ownerEmail", "ownerEmail", { unique: false });
        drafts.createIndex("menu", "menu", { unique: false });
        drafts.createIndex("status", "status", { unique: false });
      }

      if (!db.objectStoreNames.contains("attachments")) {
        const attachments = db.createObjectStore("attachments", { keyPath: "attachmentId" });
        attachments.createIndex("draftId", "draftId", { unique: false });
        attachments.createIndex("status", "status", { unique: false });
      }
    };

    request.onsuccess = () => {

      batchDatabase = request.result;

      batchDatabase.onversionchange = () => {
        batchDatabase.close();
        batchDatabase = null;
      };

      resolve(batchDatabase);
    };

    request.onerror = () => {
      reject(
        request.error ||
        new Error("Database lokal gagal dibuka.")
      );
    };

    request.onblocked = () => {
      reject(new Error("Pembaruan penyimpanan lokal tertahan oleh tab Inventory/Logistic versi lama. Tutup tab atau PWA lain, lalu buka kembali aplikasi."));
    };
  });
}


// ==================================================
// 6. SIMPAN BATCH KE INDEXEDDB
// ==================================================

async function saveLocalBatch(batch) {

  const db = await openBatchDatabase();

  return new Promise((resolve, reject) => {

    const transaction = db.transaction(
      DB_STORE,
      "readwrite"
    );

    const store = transaction.objectStore(DB_STORE);

    store.put(batch);

    transaction.oncomplete = () => resolve(true);

    transaction.onerror = () => {
      reject(
        transaction.error ||
        new Error("Gagal menyimpan arsip lokal.")
      );
    };

    transaction.onabort = () => {
      reject(
        transaction.error ||
        new Error("Penyimpanan arsip dibatalkan.")
      );
    };
  });
}


// ==================================================
// 7. AMBIL BATCH DARI INDEXEDDB
// ==================================================

async function getLocalBatch(menu) {

  const db = await openBatchDatabase();

  return new Promise((resolve, reject) => {

    const transaction = db.transaction(
      DB_STORE,
      "readonly"
    );

    const request = transaction
      .objectStore(DB_STORE)
      .get(menu);

    request.onsuccess = () => {
      resolve(request.result || null);
    };

    request.onerror = () => {
      reject(
        request.error ||
        new Error("Gagal membaca arsip lokal.")
      );
    };
  });
}


// ==================================================
// 8. HAPUS BATCH LOKAL
// ==================================================

async function deleteLocalBatch(menu) {

  const db = await openBatchDatabase();

  return new Promise((resolve, reject) => {

    const transaction = db.transaction(
      DB_STORE,
      "readwrite"
    );

    transaction.objectStore(DB_STORE).delete(menu);

    transaction.oncomplete = () => resolve(true);

    transaction.onerror = () => {
      reject(
        transaction.error ||
        new Error("Gagal menghapus arsip lokal.")
      );
    };
  });
}


// ==================================================
// 9. AMBIL / BUAT BATCH AKTIF
// ==================================================

async function getOrCreateBatch(menu) {

  if (!BATCH_MENUS.includes(menu)) {
    throw new Error("Menu tidak mendukung Batch Processing.");
  }

  const saved = await getLocalBatch(menu);

  if (saved) {

    if (typeof saved.logisticName !== "string") {
      saved.logisticName = "";
    }

    if (!Array.isArray(saved.items)) {
      saved.items = [];
    }

    // Penanganan satu kali untuk batch historis yang telah dikonfirmasi
    // REJECTED oleh backend. Tidak memengaruhi batch EXPORTING lainnya.
    if (
      saved.batchId === "SANY-MWGJQD2P-I20UM7" &&
      saved.status === "EXPORTING"
    ) {

      saved.status = "REJECTED";
      saved.recoveryRequired = false;
      saved.updatedAt = new Date().toISOString();

      await saveLocalBatch(saved);
    }

    // Batch dengan status akhir tidak digunakan kembali.
    if (
      saved.status === "COMPLETED" ||
      saved.status === "REJECTED"
    ) {

      const newBatch = {
        batchId: createBatchId(),
        menu: menu,
        picEmail: currentUser.email,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: "DRAFT",
        logisticName: "",
        items: []
      };

      await saveLocalBatch(newBatch);

      activeBatch = newBatch;

      return newBatch;
    }

    // Batch lain yang masih EXPORTING tetap ditahan.
    activeBatch = saved;

    return saved;
  }

  const batch = {
    batchId: createBatchId(),
    menu: menu,
    picEmail: currentUser.email,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "DRAFT",
    logisticName: "",
    items: []
  };

  await saveLocalBatch(batch);

  activeBatch = batch;

  return batch;
}
// ==================================================
// 10. NOTIFIKASI
// ==================================================

function showToast(message, type = "success") {
  let toast = document.getElementById("sanyToast");

  if (!toast) {
    toast = document.createElement("div");
    toast.id = "sanyToast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    document.body.appendChild(toast);
  }

  clearTimeout(toast.timer);
  clearTimeout(toast.hideTimer);

  toast.className = "sany-toast sany-toast-" +
    (type === "success" ? "success" : "error");

  toast.textContent = message;
  toast.classList.remove("sany-toast-hidden", "sany-toast-leave");

  // Reflow allows the enter animation to replay for consecutive messages.
  void toast.offsetWidth;
  toast.classList.add("sany-toast-visible");

  toast.timer = setTimeout(() => {
    toast.classList.remove("sany-toast-visible");
    toast.classList.add("sany-toast-leave");

    toast.hideTimer = setTimeout(() => {
      toast.classList.remove("sany-toast-leave");
      toast.classList.add("sany-toast-hidden");
    }, 260);
  }, 3000);
}

// ==================================================
// 11. LOGIN
// ==================================================

function showLogin(message = "") {

  stopScanner();
  clearSelectedAttachments();

  main.innerHTML = `
    <section style="
      max-width:420px;
      margin:60px auto;
      padding:30px;
      background:white;
      border-radius:12px;
      text-align:center;
    ">

      <h2>SANY LOGISTIC SYSTEM</h2>

      <p>Login menggunakan akun Google terdaftar.</p>

      <button id="googleLogin">
        LOGIN WITH GOOGLE
      </button>

      <p
        style="color:#C62828"
        id="loginMessage"
      ></p>

    </section>
  `;

  document.getElementById("loginMessage").textContent = message;

  document.getElementById("googleLogin").onclick = async () => {

    try {
      await auth.signInWithPopup(googleProvider);

    } catch (error) {

      showLogin("Login gagal: " + error.message);
    }
  };
}


// ==================================================
// 12. VERIFIKASI AKSES
// ==================================================

async function verifyAccess(user) {

  try {

    const token = await user.getIdToken();

    const result = await callAppsScript({
      action: "AUTH_ME",
      idToken: token
    });

    if (!result.success) {
      throw new Error(
        result.message || "Akses ditolak."
      );
    }

    currentUser = result.user;

    showDashboard();

  } catch (error) {

    console.error("Verifikasi akses:", error);

    await auth.signOut();

    showLogin(error.message);
  }
}


// ==================================================
// 13. DASHBOARD
// ==================================================

function showDashboard() {

  stopScanner();
  clearSelectedAttachments();

  currentMenu = null;
  activeBatch = null;

  main.innerHTML = originalDashboard;

  const userBar = document.createElement("div");

  userBar.style.cssText = `
    display:flex;
    justify-content:space-between;
    align-items:center;
    gap:10px;
    flex-wrap:wrap;
    padding:12px;
    background:#f5f5f5;
    border-radius:8px;
    margin:15px auto;
    max-width:1000px;
  `;

  const userInfo = document.createElement("span");

  userInfo.textContent =
    currentUser.email + " | " + currentUser.role;

  const logout = document.createElement("button");

  logout.textContent = "LOGOUT";

  logout.onclick = async () => {

    await stopScanner();

    await auth.signOut();
  };

  userBar.append(userInfo, logout);

  main.insertBefore(userBar, main.firstChild);
}


// ==================================================
// 14. STATUS LOGIN
// ==================================================

auth.onAuthStateChanged(user => {

  if (user) {

main.innerHTML = `
  <section class="sany-loader-screen" role="status" aria-live="polite">
    <div class="sany-loader-card">
      <div class="sany-spinner" aria-hidden="true"></div>
      <h2>Memeriksa akses...</h2>
      <p>Mohon tunggu sebentar</p>
    </div>
  </section>
`;

verifyAccess(user);
  } else {

    currentUser = null;

    showLogin();
  }
});


// ==================================================
// AKHIR BAGIAN 1 DARI 6
// ==================================================
// ==================================================
// BAGIAN 2 DARI 6
// PEMBUKAAN MENU DAN INPUT BATCH
// ==================================================


// ==================================================
// 15. BUKA MENU
// ==================================================

async function openMenu(id) {

  if (!currentUser) {
    showLogin("Silakan login terlebih dahulu.");
    return;
  }

  if (!menus.find(item => item.id === id)) return;

  await stopScanner();

  clearSelectedAttachments();
  // The selected file objects are rehydrated from IndexedDB when the menu opens again.
  currentAttachmentDraft = null;

  currentMenu = id;
  currentStep = "scan";
  inputMethod = "MANUAL";
  qrCameraId = null;
  activeBatch = null;

  try {

    if (BATCH_MENUS.includes(id)) {

      await getOrCreateBatch(id);

      // Duplikat hanya diperiksa terhadap item di batch aktif.
      // Riwayat DO pada spreadsheet tidak digunakan untuk memblokir batch baru.

      renderBatchScreen();

      const input = document.getElementById("doNumber");

      if (input) input.focus();

    } else {

      // Semua menu memakai aktivasi kamera manual.
      // PDA tetap dapat mengirim hasil scan melalui keyboard-wedge.
      renderScanScreen();

      const input = document.getElementById("doNumber");

      if (input) input.focus();
    }

  } catch (error) {

    console.error("Buka menu:", error);

    showToast(
      "Gagal membuka menu: " + error.message,
      "error"
    );
  }
}


// ==================================================
// 16. NORMALISASI DO
// ==================================================

function normalizeDONumber(value) {

  return String(value || "")
    .trim()
    .toUpperCase();
}


// ==================================================
// 17. ESCAPE HTML
// ==================================================

function escapeHTML(value) {

  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}


// ==================================================
// 18. TAMPILAN BATCH
// ==================================================

function renderBatchScreen() {

  if (!activeBatch || !currentMenu) return;

  const menu = menus.find(item => item.id === currentMenu);

  if (!menu) return;

  currentStep = "batch";

  const total = activeBatch.items.length;

  const scanCount = activeBatch.items.filter(
    item => item.inputMethod === "SCAN"
  ).length;

  const manualCount = activeBatch.items.filter(
    item => item.inputMethod === "MANUAL"
  ).length;

  main.innerHTML = `
    <section
      class="form-scan"
      style="
        max-width:650px;
        margin:auto;
        padding:15px;
      "
    >

      <button
        type="button"
        onclick="goHome()"
      >
        ← Kembali
      </button>

      <h2>${escapeHTML(menu.title)}</h2>

      <div
        style="
          background:#e8f5e9;
          padding:12px;
          border-radius:8px;
          margin:12px 0;
          color:#216b32;
          font-weight:bold;
        "
      >
        BATCH MODE AKTIF
      </div>

      <div
        style="
          background:#f3f6fa;
          padding:12px;
          border-radius:8px;
          margin-bottom:15px;
        "
      >

        <div style="font-size:12px;color:#666">
          ID BATCH
        </div>

        <strong>${escapeHTML(activeBatch.batchId)}</strong>

        ${
          currentMenu === "trucking"
            ? `
              <div style="margin-top:15px">
                <label for="batchLogisticName">
                  Logistic Name *
                </label>

                <input
                  type="text"
                  id="batchLogisticName"
                  value="${escapeHTML(activeBatch.logisticName || "")}"
                  placeholder="Nama logistic / pengangkut"
                  autocomplete="off"
                  style="
                    width:100%;
                    box-sizing:border-box;
                    padding:12px;
                    margin-top:7px;
                  "
                >
              </div>
            `
            : ""
        }

        <div
          style="
            display:flex;
            gap:10px;
            flex-wrap:wrap;
            margin-top:12px;
          "
        >

          <div
            style="
              flex:1;
              min-width:100px;
              background:white;
              padding:12px;
              border-radius:7px;
            "
          >
            <div style="font-size:12px;color:#666">
              TOTAL DO
            </div>

            <strong
              id="batchTotal"
              style="font-size:24px"
            >${total}</strong>
          </div>

          <div
            style="
              flex:1;
              min-width:100px;
              background:white;
              padding:12px;
              border-radius:7px;
            "
          >
            <div style="font-size:12px;color:#666">
              HASIL SCAN
            </div>

            <strong
              id="batchScanCount"
              style="font-size:24px"
            >${scanCount}</strong>
          </div>

          <div
            style="
              flex:1;
              min-width:100px;
              background:white;
              padding:12px;
              border-radius:7px;
            "
          >
            <div style="font-size:12px;color:#666">
              INPUT MANUAL
            </div>

            <strong
              id="batchManualCount"
              style="font-size:24px"
            >${manualCount}</strong>
          </div>

        </div>
      </div>

      <div style="text-align:center;margin:15px 0">
        <button
          type="button"
          id="batchCameraButton"
          style="
            width:100%;
            max-width:350px;
            padding:12px;
          "
        >
          AKTIFKAN KAMERA HP
        </button>

        <div
          id="reader"
          style="
            width:100%;
            max-width:350px;
            margin:15px auto;
            min-height:0;
          "
        ></div>
      </div>

      <p style="text-align:center">
        Gunakan tombol scanner fisik PDA untuk membaca barcode,
        atau aktifkan kamera HP jika diperlukan.
      </p>

      <label for="doNumber">
        DO Number
      </label>

      <input
        type="text"
        id="doNumber"
        placeholder="Scan barcode atau ketik DO Number"
        autocomplete="off"
        autocapitalize="characters"
        style="
          width:100%;
          box-sizing:border-box;
          padding:13px;
          font-size:16px;
          margin:8px 0;
        "
      >

      <label for="batchRemarks">
        Remarks
      </label>

      <textarea
        id="batchRemarks"
        placeholder="Catatan tambahan untuk DO ini (opsional)"
        maxlength="1000"
        rows="2"
        style="
          width:100%;
          box-sizing:border-box;
          padding:12px;
          margin:8px 0;
          font-family:inherit;
          resize:vertical;
        "
      ></textarea>

      <div
        style="
          display:flex;
          gap:8px;
          margin-top:8px;
        "
      >

        <button
          type="button"
          id="batchScanModeButton"
          style="flex:1;padding:12px"
        >
          MODE SCAN
        </button>

        <button
          type="button"
          id="batchManualModeButton"
          style="flex:1;padding:12px"
        >
          MODE MANUAL
        </button>

      </div>

      <button
        type="button"
        id="addBatchDOButton"
        style="
          width:100%;
          padding:14px;
          margin-top:12px;
          background:#174ea6;
          color:white;
          border:0;
          border-radius:7px;
          font-weight:bold;
        "
      >
        TAMBAHKAN DO
      </button>

      <p
        id="batchInputStatus"
        style="
          text-align:center;
          color:#555;
          font-size:13px;
        "
      >
        Metode input: MANUAL
      </p>

      <div
        style="
          margin-top:22px;
          display:flex;
          justify-content:space-between;
          align-items:center;
          gap:8px;
        "
      >

        <h3 style="margin:0">
          Daftar DO Batch
        </h3>

        <button
          type="button"
          id="refreshBatchButton"
        >
          PERBARUI
        </button>

      </div>

      <div
        id="batchList"
        style="margin-top:12px"
      ></div>

      <div
        style="
          margin-top:20px;
          padding:12px;
          background:#fff8e1;
          border-radius:8px;
          color:#795900;
          font-size:13px;
        "
      >
        DO tersimpan sementara di perangkat ini.
        Transaksi belum masuk Spreadsheet sampai
        proses ekspor dilakukan.
      </div>

      <button
        type="button"
        id="reviewBatchButton"
        style="
          width:100%;
          padding:15px;
          margin-top:15px;
          background:#218838;
          color:white;
          border:0;
          border-radius:7px;
          font-weight:bold;
        "
      >
        REVIEW DAN SIMPAN SEMUA
      </button>

      <p
        id="batchSaveStatus"
        style="text-align:center"
      ></p>

    </section>
  `;

  bindBatchScreenEvents();

  renderBatchList();
}


// ==================================================
// 19. EVENT TAMPILAN BATCH
// ==================================================

function bindBatchScreenEvents() {

  const input = document.getElementById("doNumber");

  const addButton = document.getElementById(
    "addBatchDOButton"
  );

  const scanButton = document.getElementById(
    "batchScanModeButton"
  );

  const cameraButton = document.getElementById(
    "batchCameraButton"
  );

  const manualButton = document.getElementById(
    "batchManualModeButton"
  );

  const reviewButton = document.getElementById(
    "reviewBatchButton"
  );

  const refreshButton = document.getElementById(
    "refreshBatchButton"
  );

  if (!input) return;

  // Keyboard wedge PDA biasanya mengirim Enter.
  input.addEventListener("keydown", event => {

    if (event.key !== "Enter") return;

    event.preventDefault();

    if (currentStep !== "batch") return;

    if (!input.value.trim()) return;

    if (inputMethod === "MANUAL") {
      addBatchDO("MANUAL");
    } else {
      addBatchDO("SCAN");
    }
  });

  addButton.onclick = () => {

    addBatchDO(inputMethod);
  };

  scanButton.onclick = () => {

    inputMethod = "SCAN";

    updateBatchInputStatus();

    input.focus();
  };

  if (cameraButton) {

    cameraButton.onclick = async () => {

      await startScanner();

    };

  }

  manualButton.onclick = async () => {

    inputMethod = "MANUAL";

    updateBatchInputStatus();

    input.focus();
  };

  refreshButton.onclick = () => {

    renderBatchList();
  };

  reviewButton.onclick = () => {

    reviewBatch();
  };

  updateBatchInputStatus();
}


// ==================================================
// 20. STATUS METODE INPUT
// ==================================================

function updateBatchInputStatus() {

  const status = document.getElementById(
    "batchInputStatus"
  );

  if (!status) return;

  status.textContent =
    "Metode input: " +
    (inputMethod === "SCAN" ? "SCAN" : "MANUAL");
}

// ==================================================
// 21. TAMBAHKAN DO KE BATCH
// ==================================================

async function addBatchDO(method = "MANUAL", value = null) {

  if (batchSaving) {
    const pendingValue = String(
      value !== null
        ? value
        : (document.getElementById("doNumber")?.value || "")
    ).trim();
    const pendingNormalized = normalizeDONumber(pendingValue);
    const alreadyInActiveBatch = Boolean(
      pendingNormalized &&
      activeBatch &&
      Array.isArray(activeBatch.items) &&
      activeBatch.items.some(item =>
        normalizeDONumber(item.doNumber) === pendingNormalized
      )
    );

    showToast(
      alreadyInActiveBatch
        ? "DO " + pendingValue + " sudah ada dalam batch ini. Scan ditolak."
        : "Scan sebelumnya masih disimpan. Tunggu sebentar.",
      "error"
    );
    return;
  }

  if (!activeBatch) {
    showToast("Batch belum tersedia.", "error");
    return;
  }

  if (activeBatch.status !== "DRAFT") {
    showToast("Batch sedang diproses dan tidak dapat diubah.", "error");
    return;
  }

  const input = document.getElementById("doNumber");
  const remarksInput = document.getElementById("batchRemarks");

  const rawValue = value !== null
    ? value
    : input ? input.value : "";

  const doNumber = String(rawValue || "").trim();

  if (!doNumber) {
    showToast("DO Number wajib diisi.", "error");
    if (input) input.focus();
    return;
  }

  if (doNumber.length > 80) {
    showToast("DO Number maksimal 80 karakter.", "error");
    return;
  }

  const normalized = normalizeDONumber(doNumber);

  // Satu-satunya aturan duplikat saat scan: DO sudah ada di batch aktif.
  // DO yang pernah diekspor pada batch/menu lain tetap boleh diproses.
  const duplicate = activeBatch.items.some(item =>
    normalizeDONumber(item.doNumber) === normalized
  );

  if (duplicate) {
    showToast("DO " + doNumber + " sudah ada dalam batch ini.", "error");
    if (input && value === null) {
      input.select();
      input.focus();
    }
    return;
  }

  // Ambil Remarks langsung dari textarea.
  const remarks = remarksInput
    ? String(remarksInput.value || "").trim()
    : "";

  if (remarks.length > 1000) {
    showToast("Remarks maksimal 1000 karakter.", "error");
    return;
  }

  let logisticName = "";

  if (activeBatch.menu === "trucking") {

    const logisticInput = document.getElementById("batchLogisticName");

    logisticName = logisticInput
      ? logisticInput.value.trim()
      : (activeBatch.logisticName || "");

    // Logistic Name bersifat opsional sesuai kontrak backend v3.2.0.
    activeBatch.logisticName = logisticName;
  }

batchSaving = true;

try {

  const item = {
      itemId: createBatchId(),
      batchId: activeBatch.batchId,
      sequence: activeBatch.items.length + 1,
      doNumber: doNumber,
      normalizedDO: normalized,
      inputMethod: method === "SCAN" ? "SCAN" : "MANUAL",
      remarks: remarks,
      createdAt: new Date().toISOString(),
      status: "PENDING"
    };

    // Debug: pastikan Remarks masuk ke item.
    console.log("BATCH REMARKS CHECK:", {
      doNumber: item.doNumber,
      remarks: item.remarks,
      remarksLength: item.remarks.length
    });

    activeBatch.items.push(item);

    activeBatch.updatedAt = new Date().toISOString();

    await saveLocalBatch(activeBatch);

    if (input) {
      input.value = "";
      input.focus();
    }

    if (remarksInput) {
      remarksInput.value = "";
    }

    renderBatchList();
    updateBatchCounters();

    showToast(
      remarks
        ? "DO dan Remarks berhasil ditambahkan: " + doNumber
        : "DO berhasil ditambahkan: " + doNumber,
      "success"
    );

  } catch (error) {

    console.error("Tambah DO batch:", error);

    showToast(
      "Gagal menyimpan DO: " + error.message,
      "error"
    );

  } finally {

    batchSaving = false;
  }
}

// ==================================================
// 22. HASIL SCAN QR / PDA
// ==================================================

async function handleDOScanned(value) {

  const doNumber = String(value || "").trim();

  if (!doNumber) return;

  if (BATCH_MENUS.includes(currentMenu)) {

    if (currentStep !== "batch") return;

    inputMethod = "SCAN";

    const input = document.getElementById("doNumber");

    if (input) {
      input.value = doNumber;
    }

    updateBatchInputStatus();

    await addBatchDO("SCAN", doNumber);

    return;
  }

  // Self Pickup dan DO Balik menggunakan alur transaksi satuan.
  if (currentStep !== "scan") return;

  const oldInput = document.getElementById("doNumber");

  if (oldInput) {
    oldInput.value = doNumber;
  }

  inputMethod = "SCAN";

  await stopScanner();

  const method = document.getElementById("inputMethod");

  if (method) {
    method.textContent = "Metode input: SCAN";
  }

  if (["selfpickup", "do-balik-dokumentasi"].includes(currentMenu)) {

    await openSelfPickupDocumentation();

  } else {

    showToast(
      "DO berhasil terbaca: " + doNumber
    );
  }
}


// ==================================================
// 23. TAMPILKAN DAFTAR DO
// ==================================================

function renderBatchList() {

  const container = document.getElementById("batchList");

  if (!container || !activeBatch) return;

  const items = activeBatch.items || [];

  if (items.length === 0) {

    container.innerHTML = `
      <div
        style="
          padding:25px 12px;
          text-align:center;
          color:#777;
          background:#f7f7f7;
          border-radius:8px;
        "
      >
        Belum ada DO dalam batch.
        <br>
        Silakan scan atau input DO.
      </div>
    `;

    updateBatchCounters();

    return;
  }

  container.innerHTML = "";

  items.forEach((item, index) => {

    const card = document.createElement("div");
    card.classList.add("sany-do-card");
    card.style.setProperty("--sany-card-index", Math.min(index, 10));

    card.style.cssText = `
      display:flex;
      justify-content:space-between;
      align-items:center;
      gap:10px;
      padding:12px;
      margin-bottom:8px;
      border:1px solid #ddd;
      border-radius:8px;
      background:white;
    `;

    const info = document.createElement("div");

    info.style.cssText = `
      min-width:0;
      flex:1;
      overflow-wrap:anywhere;
    `;

    const number = document.createElement("strong");

    number.textContent =
      (index + 1) + ". " + item.doNumber;

    const metadata = document.createElement("div");

    metadata.style.cssText = `
      font-size:12px;
      color:#777;
      margin-top:5px;
    `;

    metadata.textContent =
      item.inputMethod +
      " | " +
      new Date(item.createdAt).toLocaleTimeString("id-ID") +
      (item.remarks ? " | Remarks: " + item.remarks : "");

    const status = document.createElement("div");

    status.style.cssText = `
      font-size:11px;
      color:#218838;
      margin-top:4px;
    `;

    status.textContent = item.status || "PENDING";

    info.append(number, metadata, status);

    const remove = document.createElement("button");

    remove.type = "button";
    remove.textContent = "HAPUS";

    remove.style.cssText = `
      padding:8px 10px;
      color:white;
      background:#C62828;
      border:0;
      border-radius:5px;
      flex-shrink:0;
    `;

    remove.onclick = () => {

      removeBatchDO(item.itemId);
    };

    card.append(info, remove);

    container.appendChild(card);
  });

  updateBatchCounters();
}


// ==================================================
// 24. PERBARUI COUNTER
// ==================================================

function updateBatchCounters() {

  if (!activeBatch) return;

  const items = activeBatch.items || [];

  const total = items.length;

  const scanCount = items.filter(
    item => item.inputMethod === "SCAN"
  ).length;

  const manualCount = items.filter(
    item => item.inputMethod === "MANUAL"
  ).length;

  const totalElement = document.getElementById(
    "batchTotal"
  );

  const scanElement = document.getElementById(
    "batchScanCount"
  );

  const manualElement = document.getElementById(
    "batchManualCount"
  );

  if (totalElement) totalElement.textContent = total;

  if (scanElement) scanElement.textContent = scanCount;

  if (manualElement) manualElement.textContent = manualCount;
}


// ==================================================
// 25. HAPUS DO DARI BATCH
// ==================================================

async function removeBatchDO(itemId) {

  if (!activeBatch) return;

  if (activeBatch.status !== "DRAFT") {
    showToast(
      "Batch sedang diproses dan tidak dapat diubah.",
      "error"
    );
    return;
  }

  const index = activeBatch.items.findIndex(
    item => item.itemId === itemId
  );

  if (index < 0) return;

  const item = activeBatch.items[index];

  const confirmed = window.confirm(
    "Hapus DO " + item.doNumber + " dari batch?"
  );

  if (!confirmed) return;

  try {

    activeBatch.items.splice(index, 1);

    // Susun ulang nomor urut.
    activeBatch.items.forEach((entry, i) => {
      entry.sequence = i + 1;
    });

    activeBatch.updatedAt = new Date().toISOString();

    await saveLocalBatch(activeBatch);

    renderBatchList();

    showToast(
      "DO berhasil dihapus dari batch."
    );

  } catch (error) {

    console.error("Hapus DO batch:", error);

    showToast(
      "Gagal menghapus DO: " + error.message,
      "error"
    );
  }
}


// ==================================================
// AKHIR BAGIAN 2 DARI 6
// ==================================================
// BAGIAN 3 DARI 6
// REVIEW DAN VALIDASI BATCH
// ==================================================


// ==================================================
// 26. HALAMAN REVIEW BATCH
// ==================================================

function reviewBatch() {

  if (!activeBatch) {
    showToast("Batch belum tersedia.", "error");
    return;
  }

  if (activeBatch.status !== "DRAFT") {
    showToast("Batch tidak dalam status DRAFT.", "error");
    return;
  }

  if (!activeBatch.items || activeBatch.items.length === 0) {
    showToast("Belum ada DO untuk diperiksa.", "error");
    return;
  }

  stopScanner();

  currentStep = "review";

  renderBatchReview();
}


// ==================================================
// 27. TAMPILKAN HALAMAN REVIEW
// ==================================================

function renderBatchReview() {

  if (!activeBatch) return;

  const menu = menus.find(
    item => item.id === activeBatch.menu
  );

  if (!menu) return;

  const items = activeBatch.items || [];

  const total = items.length;

  const scanCount = items.filter(
    item => item.inputMethod === "SCAN"
  ).length;

  const manualCount = items.filter(
    item => item.inputMethod === "MANUAL"
  ).length;

  main.innerHTML = `
    <section
      style="
        max-width:700px;
        margin:auto;
        padding:15px;
      "
    >

      <button
        type="button"
        id="backToBatchButton"
      >
        ← Kembali ke daftar DO
      </button>

      <h2>Review Batch</h2>

      <p>${escapeHTML(menu.title)}</p>

      <div
        style="
          padding:14px;
          background:#f3f6fa;
          border-radius:8px;
          margin:15px 0;
        "
      >

        <div style="font-size:12px;color:#666">
          ID BATCH
        </div>

        <strong>${escapeHTML(activeBatch.batchId)}</strong>

        <div
          style="
            display:grid;
            grid-template-columns:repeat(3,minmax(0,1fr));
            gap:8px;
            margin-top:15px;
          "
        >

          <div style="background:white;padding:10px;border-radius:7px">
            <div style="font-size:11px;color:#777">TOTAL DO</div>
            <strong style="font-size:22px">${total}</strong>
          </div>

          <div style="background:white;padding:10px;border-radius:7px">
            <div style="font-size:11px;color:#777">SCAN</div>
            <strong style="font-size:22px">${scanCount}</strong>
          </div>

          <div style="background:white;padding:10px;border-radius:7px">
            <div style="font-size:11px;color:#777">MANUAL</div>
            <strong style="font-size:22px">${manualCount}</strong>
          </div>

        </div>

      </div>

      <div
        style="
          background:#fff8e1;
          padding:12px;
          border-radius:8px;
          margin-bottom:15px;
          color:#795900;
          font-size:13px;
        "
      >
        Periksa kembali nomor DO sebelum mengekspor
        seluruh batch ke Spreadsheet.
      </div>

      <label for="reviewSearch">
        Cari DO
      </label>

      <input
        type="search"
        id="reviewSearch"
        placeholder="Masukkan nomor DO..."
        style="
          width:100%;
          box-sizing:border-box;
          padding:12px;
          margin:8px 0 15px;
        "
      >

      <div
        style="
          display:flex;
          justify-content:space-between;
          align-items:center;
          gap:10px;
        "
      >
        <h3>Daftar DO</h3>
        <span id="reviewVisibleCount"></span>
      </div>

      <div id="reviewBatchList"></div>

      <div
        style="
          display:flex;
          gap:10px;
          flex-wrap:wrap;
          margin-top:20px;
        "
      >

        <button
          type="button"
          id="reviewBackButton"
          style="
            flex:1;
            min-width:130px;
            padding:14px;
          "
        >
          TAMBAH DO LAGI
        </button>

        <button
          type="button"
          id="exportBatchButton"
          style="
            flex:1;
            min-width:160px;
            padding:14px;
            background:#218838;
            color:white;
            border:0;
            border-radius:7px;
            font-weight:bold;
          "
        >
          EKSPOR SEMUA
        </button>

      </div>

      <p
        id="reviewStatus"
        style="text-align:center;margin-top:15px"
      ></p>

    </section>
  `;

  document.getElementById("backToBatchButton").onclick =
    returnToBatchScreen;

  document.getElementById("reviewBackButton").onclick =
    returnToBatchScreen;

  document.getElementById("exportBatchButton").onclick =
    confirmBatchExport;

  document.getElementById("reviewSearch").addEventListener(
    "input",
    event => {
      renderReviewList(event.target.value);
    }
  );

  renderReviewList();
}


// ==================================================
// 28. TAMPILKAN DAFTAR REVIEW
// ==================================================

function renderReviewList(search = "") {

  const container = document.getElementById(
    "reviewBatchList"
  );

  const counter = document.getElementById(
    "reviewVisibleCount"
  );

  if (!container || !activeBatch) return;

  const keyword = normalizeDONumber(search);

  const items = activeBatch.items.filter(item =>
    normalizeDONumber(item.doNumber).includes(keyword)
  );

  container.innerHTML = "";

  if (items.length === 0) {

    container.innerHTML = `
      <div
        style="
          padding:25px;
          text-align:center;
          color:#777;
          background:#f7f7f7;
          border-radius:8px;
        "
      >
        Tidak ada DO yang cocok.
      </div>
    `;

    if (counter) counter.textContent = "0 DO";

    return;
  }

  items.forEach(item => {

    const card = document.createElement("div");

    card.style.cssText = `
      padding:12px;
      border:1px solid #ddd;
      border-radius:8px;
      margin-bottom:8px;
      background:white;
    `;

    const number = document.createElement("strong");

    number.textContent = item.doNumber;

    const metadata = document.createElement("div");

    metadata.style.cssText = `
      font-size:12px;
      color:#777;
      margin-top:5px;
    `;

    metadata.textContent =
      "Metode: " + item.inputMethod +
      " | Status: " + (item.status || "PENDING") +
      (item.remarks ? " | Remarks: " + item.remarks : "");

    const sequence = document.createElement("div");

    sequence.style.cssText = `
      font-size:11px;
      color:#999;
      margin-top:4px;
    `;

    sequence.textContent =
      "Urutan DO: " + item.sequence;

    card.append(number, metadata, sequence);

    container.appendChild(card);
  });

  if (counter) {
    counter.textContent = items.length + " DO";
  }
}


// ==================================================
// 29. KEMBALI KE HALAMAN BATCH
// ==================================================

async function returnToBatchScreen() {

  if (!activeBatch) return;

  if (activeBatch.status !== "DRAFT") {
    showToast(
      "Batch sedang diproses.",
      "error"
    );
    return;
  }

  currentStep = "batch";

  renderBatchScreen();

  const input = document.getElementById("doNumber");

  if (input) input.focus();
}


// ==================================================
// 30. KONFIRMASI EKSPOR
// ==================================================

function confirmBatchExport() {

  if (!activeBatch) {
    showToast("Batch tidak ditemukan.", "error");
    return;
  }

  const items = activeBatch.items || [];

  if (items.length === 0) {
    showToast("Tidak ada DO untuk diekspor.", "error");
    return;
  }

  if (activeBatch.status !== "DRAFT") {
    showToast(
      "Batch sedang diproses atau sudah selesai.",
      "error"
    );
    return;
  }

  const confirmed = window.confirm(
    "KONFIRMASI EKSPOR BATCH\n\n" +
    "ID Batch: " + activeBatch.batchId + "\n" +
    "Menu: " + activeBatch.menu + "\n" +
    "Total DO: " + items.length + "\n\n" +
    "Pastikan seluruh nomor DO sudah benar.\n\n" +
    "Lanjutkan proses ekspor?"
  );

  if (!confirmed) return;

  // Proses ekspor akan dihubungkan ke backend
  // pada bagian selanjutnya.

  if (typeof exportBatchToServer !== "function") {

    showToast(
      "Modul ekspor belum tersedia. Tunggu revisi berikutnya.",
      "error"
    );

    return;
  }

  exportBatchToServer();
}


// ==================================================
// 31. VALIDASI STRUKTUR BATCH
// ==================================================

function validateBatchStructure(batch) {

  if (!batch || typeof batch !== "object") {
    throw new Error("Data batch tidak valid.");
  }

  if (!batch.batchId) {
    throw new Error("ID Batch tidak ditemukan.");
  }

  if (!BATCH_MENUS.includes(batch.menu)) {
    throw new Error("Menu batch tidak valid.");
  }

  if (!Array.isArray(batch.items) || batch.items.length === 0) {
    throw new Error("Batch belum memiliki DO.");
  }

  const seen = new Set();

  for (const item of batch.items) {

    const doNumber = String(item.doNumber || "").trim();

    if (!doNumber) {
      throw new Error("Ditemukan DO Number kosong.");
    }

    if (doNumber.length > 80) {
      throw new Error(
        "DO " + doNumber + " melebihi 80 karakter."
      );
    }

    const normalized = normalizeDONumber(doNumber);

    if (seen.has(normalized)) {
      throw new Error(
        "Terdapat DO duplikat: " + doNumber
      );
    }

    seen.add(normalized);

    if (!["SCAN", "MANUAL"].includes(item.inputMethod)) {
      throw new Error(
        "Metode input DO " + doNumber + " tidak valid."
      );
    }

    if (String(item.remarks || "").length > 1000) {
      throw new Error("Remarks DO " + doNumber + " melebihi 1000 karakter.");
    }
  }

  return true;
}


// ==================================================
// 32. SIMPAN PERUBAHAN TERAKHIR SEBELUM EKSPOR
// ==================================================

async function prepareBatchForExport() {

  if (!activeBatch) {
    throw new Error("Batch tidak ditemukan.");
  }

  validateBatchStructure(activeBatch);

  activeBatch.updatedAt = new Date().toISOString();

  await saveLocalBatch(activeBatch);

  return {
    batchId: activeBatch.batchId,
    menu: activeBatch.menu,
    picEmail: activeBatch.picEmail,
    logisticName: activeBatch.menu === "trucking"
      ? String(activeBatch.logisticName || "").trim()
      : "",
    createdAt: activeBatch.createdAt,
    updatedAt: activeBatch.updatedAt,
    items: activeBatch.items.map(item => ({
      itemId: item.itemId,
      sequence: item.sequence,
      doNumber: item.doNumber,
      inputMethod: item.inputMethod,
      remarks: item.remarks || "",
      createdAt: item.createdAt,
      status: item.status
    }))
  };
}


// ==================================================
// AKHIR BAGIAN 3 DARI 6
// BAGIAN 4 DARI 6
// MESIN EKSPOR DAN PEMULIHAN BATCH
// ==================================================


// ==================================================
// 33. STATUS EKSPOR
// ==================================================

let batchExporting = false;


// ==================================================
// 34. TAMPILAN PROGRES EKSPOR
// ==================================================

function renderExportProgress(message, percentage = 0) {

  const status = document.getElementById("reviewStatus");

  const button = document.getElementById(
    "exportBatchButton"
  );

  if (status) {

    status.innerHTML = `
      <div style="margin:15px 0;text-align:left">

        <strong>${escapeHTML(message)}</strong>

        <div style="
          width:100%;
          height:10px;
          background:#e5e5e5;
          border-radius:10px;
          overflow:hidden;
          margin-top:10px;
        ">

          <div style="
            width:${Math.max(0, Math.min(100, percentage))}%;
            height:100%;
            background:#218838;
            transition:width .2s;
          "></div>

        </div>

        <p style="font-size:12px;color:#777">
          ${Math.round(percentage)}%
        </p>

      </div>
    `;
  }

  if (button) {
    button.disabled = true;
    button.classList.add("sany-is-loading");
    button.textContent = "SEDANG MENGEKSPOR...";
  }
}


// ==================================================
// 35. AKTIFKAN KEMBALI TOMBOL EKSPOR
// ==================================================

function restoreExportButton() {

  const button = document.getElementById(
    "exportBatchButton"
  );

  if (button) {
    button.disabled = false;
    button.classList.remove("sany-is-loading");
    button.textContent = "EKSPOR SEMUA";
  }
}


// ==================================================
// 36. KUNCI BATCH LOKAL
// ==================================================

async function lockBatchForExport() {

  if (!activeBatch) {
    throw new Error("Batch tidak ditemukan.");
  }

  if (activeBatch.status !== "DRAFT") {
    throw new Error(
      "Batch tidak dalam status DRAFT."
    );
  }

  validateBatchStructure(activeBatch);

  activeBatch.status = "EXPORTING";

  activeBatch.exportStartedAt = new Date().toISOString();

  activeBatch.updatedAt = new Date().toISOString();

  await saveLocalBatch(activeBatch);

  return activeBatch;
}


// ==================================================
// 37. BUKA KUNCI JIKA EKSPOR GAGAL
// ==================================================

async function unlockBatchAfterFailure() {

  if (!activeBatch) return;

  // Jangan menghapus status item yang sudah berhasil.
  activeBatch.status = "DRAFT";

  activeBatch.lastExportErrorAt = new Date().toISOString();

  activeBatch.updatedAt = new Date().toISOString();

  await saveLocalBatch(activeBatch);
}


// ==================================================
// 38. KIRIM BATCH KE APPS SCRIPT
// ==================================================

async function sendBatchToServer(batchPayload) {

  if (!auth.currentUser) {
    throw new Error("Sesi login sudah berakhir.");
  }

  const token = await auth.currentUser.getIdToken();

  const request = {
    action: "BATCH_EXPORT",
    idToken: token,
    batchId: batchPayload.batchId,
    menu: batchPayload.menu,
    picEmail: batchPayload.picEmail,
    logisticName: batchPayload.logisticName || "",
    createdAt: batchPayload.createdAt,
    items: batchPayload.items.map(item => ({
      itemId: item.itemId,
      sequence: item.sequence,
      doNumber: item.doNumber,
      inputMethod: item.inputMethod,
      remarks: item.remarks || "",
      createdAt: item.createdAt
    }))
  };

  const result = await callAppsScript(request);

  if (!result || result.success !== true) {

    throw new Error(
      result && result.message
        ? result.message
        : "Server menolak ekspor batch."
    );
  }

  return result;
}
async function getBatchStatusFromServer(batchId) {
  if (!auth.currentUser) {
    throw new Error("Sesi login sudah berakhir.");
  }

  const token = await auth.currentUser.getIdToken();

  const result = await callAppsScript({
    action: "BATCH_STATUS",
    idToken: token,
    batchId: batchId
  });

  if (!result || result.success !== true) {
    throw new Error(
      result?.message || "Gagal memeriksa status batch server."
    );
  }

  return result;
}

// ==================================================
// 39. VALIDASI RESPONS SERVER
// ==================================================

function validateBatchServerResponse(result) {

  if (!result || result.success !== true) {
    throw new Error("Respons server tidak valid.");
  }

  if (!result.batchId) {
    throw new Error("ID Batch tidak terdapat dalam respons.");
  }

  if (!activeBatch || result.batchId !== activeBatch.batchId) {
    throw new Error("ID Batch server tidak cocok.");
  }

  if (!Array.isArray(result.results)) {
    throw new Error("Server tidak memberikan rincian hasil DO.");
  }

  const expectedIds = new Set(
    activeBatch.items.map(item => item.itemId)
  );

  const returnedIds = new Set();

  result.results.forEach(item => {

    if (!item.itemId || !expectedIds.has(item.itemId)) {
      throw new Error("Respons server berisi item yang tidak dikenal.");
    }

    if (![
      "EXPORTED",
      "DUPLICATE",
      "REJECTED",
      "NEEDS_REVIEW",
      "PREPARED"
    ].includes(item.status)) {
      throw new Error(
        "Status hasil server tidak dikenal untuk DO " +
        (item.doNumber || item.itemId) + "."
      );
    }

    if (returnedIds.has(item.itemId)) {
      throw new Error("Respons server memiliki item duplikat.");
    }

    returnedIds.add(item.itemId);
  });

  if (returnedIds.size !== expectedIds.size) {
    throw new Error("Respons server belum mencakup seluruh DO batch.");
  }

  return true;
}

// ==================================================
// 40. SINKRONISASI HASIL SERVER KE LOKAL
// ==================================================

async function synchronizeBatchResult(result) {

  validateBatchServerResponse(result);

  const serverItems = new Map(
    result.results.map(item => [
      item.itemId,
      item
    ])
  );

  activeBatch.items.forEach(item => {

    const serverItem = serverItems.get(item.itemId);

    item.status = serverItem.status || "PENDING";

    if (serverItem.message) {
      item.serverMessage = serverItem.message;
    }

    if (serverItem.exportedAt) {
      item.exportedAt = serverItem.exportedAt;
    }

    if (serverItem.recovered === true) {
      item.recovered = true;
    }

    if (serverItem.idempotentReplay === true) {
      item.idempotentReplay = true;
    }
  });

  const statuses = activeBatch.items.map(item => item.status);

  activeBatch.serverSummary = {
    total: Number.isFinite(Number(result.total))
      ? Number(result.total)
      : activeBatch.items.length,
    success: Number.isFinite(Number(result.successCount))
      ? Number(result.successCount)
      : statuses.filter(status => status === "EXPORTED").length,
    duplicate: Number.isFinite(Number(result.duplicateCount))
      ? Number(result.duplicateCount)
      : 0,
    failed: Number.isFinite(Number(result.failedCount))
      ? Number(result.failedCount)
      : statuses.filter(status => ["REJECTED", "NEEDS_REVIEW"].includes(status)).length
  };

  activeBatch.updatedAt = new Date().toISOString();

  await saveLocalBatch(activeBatch);

  return activeBatch.serverSummary;
}


// ==================================================
// 41. CEK STATUS HASIL EKSPOR
// ==================================================

function isBatchFullyExported() {

  if (!activeBatch || !activeBatch.items.length) {
    return false;
  }

  return activeBatch.items.every(item =>
    item.status === "EXPORTED"
  );
}


// ==================================================
// 42. MESIN EKSPOR UTAMA
// ==================================================

async function exportBatchToServer() {

  if (batchExporting) return;

  if (!activeBatch) {
    showToast("Batch tidak ditemukan.", "error");
    return;
  }

  if (activeBatch.status !== "DRAFT") {
    showToast(
      "Batch sedang diproses.",
      "error"
    );
    return;
  }

  batchExporting = true;

  let serverConfirmed = false;

  try {

    const reviewButton = document.getElementById(
      "reviewBackButton"
    );

    if (reviewButton) {
      reviewButton.disabled = true;
    }

    renderExportProgress(
      "Memvalidasi data batch...",
      10
    );

    const payload = await prepareBatchForExport();

    renderExportProgress(
      "Mengunci batch lokal...",
      25
    );

    await lockBatchForExport();

    renderExportProgress(
      "Mengirim data ke server...",
      45
    );

    const result = await sendBatchToServer(payload);

    serverConfirmed = true;

    renderExportProgress(
      "Memeriksa hasil penyimpanan server...",
      75
    );

    await synchronizeBatchResult(result);

    renderExportProgress(
      "Memastikan seluruh hasil tersimpan...",
      90
    );

    if (isBatchFullyExported()) {

      activeBatch.status = "COMPLETED";

      activeBatch.completedAt = new Date().toISOString();

      activeBatch.updatedAt = new Date().toISOString();

      await saveLocalBatch(activeBatch);

      renderExportProgress(
        "Seluruh DO berhasil diekspor.",
        100
      );

      showToast(
        "Batch berhasil disimpan ke Spreadsheet."
      );

      setTimeout(() => {
        showBatchExportResult();
      }, 700);

    } else {

const rejected =
  Number(result.duplicateCount || 0) > 0 ||
  Number(result.failedCount || 0) > 0;

activeBatch.status = rejected
  ? "REJECTED"
  : "DRAFT";

activeBatch.updatedAt = new Date().toISOString();

await saveLocalBatch(activeBatch);
      renderExportProgress(
        "Sebagian DO belum berhasil diekspor.",
        100
      );

      showToast(
        "Ada DO yang gagal atau duplikat. Periksa hasilnya.",
        "error"
      );

      setTimeout(() => {
        renderBatchReview();
      }, 1000);
    }

  } catch (error) {

    console.error("Batch export:", error);

    if (serverConfirmed) {

      // Respons server sudah diterima.
      // Jangan menghapus data lokal.
      // Jangan mengirim ulang tanpa verifikasi.

      if (activeBatch) {
        activeBatch.status = "EXPORTING";

        activeBatch.recoveryRequired = true;

        activeBatch.updatedAt = new Date().toISOString();

        await saveLocalBatch(activeBatch);
      }

      showToast(
        "Respons server sudah diterima, tetapi sinkronisasi lokal bermasalah. Jangan ekspor ulang dulu.",
        "error"
      );

    } else {

      // Tidak ada konfirmasi server.
      // Batch tetap dipertahankan untuk pemulihan.

      try {
        await unlockBatchAfterFailure();
      } catch (localError) {
        console.error("Pemulihan batch:", localError);
      }

      showToast(
        "Ekspor belum terkonfirmasi: " + error.message,
        "error"
      );
    }

    const status = document.getElementById("reviewStatus");

    if (status) {
      status.textContent = error.message;
    }

    restoreExportButton();

  } finally {

    batchExporting = false;
  }
}


// ==================================================
// 43. HALAMAN HASIL EKSPOR
// ==================================================

function showBatchExportResult() {

  if (!activeBatch) return;

  const summary = activeBatch.serverSummary || {};

  main.innerHTML = `
    <section style="
      max-width:550px;
      margin:40px auto;
      padding:20px;
      text-align:center;
    ">

      <div class="sany-success-mark" style="
        width:70px;
        height:70px;
        margin:auto;
        border-radius:50%;
        background:#e8f5e9;
        color:#218838;
        display:flex;
        align-items:center;
        justify-content:center;
        font-size:40px;
      ">
        ✓
      </div>

      <h2>Batch Selesai</h2>

      <p>Seluruh DO berhasil dikirim ke Spreadsheet.</p>

      <div style="
        padding:15px;
        background:#f3f6fa;
        border-radius:8px;
        text-align:left;
        margin:20px 0;
      ">

        <p>
          <strong>ID Batch:</strong>
          ${escapeHTML(activeBatch.batchId)}
        </p>

        <p>
          <strong>Total DO:</strong>
          ${summary.total || activeBatch.items.length}
        </p>

        <p>
          <strong>Berhasil:</strong>
          ${summary.success || activeBatch.items.length}
        </p>

      </div>

      <button
        type="button"
        id="newBatchButton"
        style="
          width:100%;
          padding:14px;
          background:#218838;
          color:white;
          border:0;
          border-radius:7px;
          font-weight:bold;
        "
      >
        MULAI BATCH BARU
      </button>

      <button
        type="button"
        id="returnDashboardButton"
        style="
          width:100%;
          padding:12px;
          margin-top:10px;
        "
      >
        KEMBALI KE DASHBOARD
      </button>

    </section>
  `;

  document.getElementById("newBatchButton").onclick =
    createNextBatch;

  document.getElementById("returnDashboardButton").onclick =
    goHome;
}


// ==================================================
// 44. BUAT BATCH BARU
// ==================================================

async function createNextBatch() {

  if (!activeBatch) {
    showToast("Batch sebelumnya tidak ditemukan.", "error");
    return;
  }

  const allowedStatuses = ["COMPLETED", "REJECTED"];

  if (!allowedStatuses.includes(activeBatch.status)) {
    showToast(
      "Batch belum memiliki status akhir yang terkonfirmasi.",
      "error"
    );
    return;
  }

  const menu = activeBatch.menu;

  try {

    const confirmed = window.confirm(
      "Buat batch baru?\n\n" +
      "Batch sebelumnya: " + activeBatch.batchId + "\n" +
      "Status: " + activeBatch.status + "\n\n" +
      "Data batch lama tidak akan dibawa ke batch baru."
    );

    if (!confirmed) return;

    await deleteLocalBatch(menu);

    activeBatch = null;

    await getOrCreateBatch(menu);

    currentMenu = menu;
    currentStep = "batch";
    inputMethod = "MANUAL";

    renderBatchScreen();

    const input = document.getElementById("doNumber");

    if (input) input.focus();

    showToast("Batch baru berhasil dibuat.");

  } catch (error) {

    console.error("Create next batch:", error);

    showToast(
      "Gagal membuat batch baru: " + error.message,
      "error"
    );
  }
}

// ==================================================
// AKHIR BAGIAN 4 DARI 6
// BAGIAN 5 DARI 6
// SELF PICKUP, QR SCANNER, DAN NAVIGASI
// ==================================================


// ==================================================
// 45. MODE MANUAL SELF PICKUP
// ==================================================

function switchToManual() {

  stopScanner();

  inputMethod = "MANUAL";

  const reader = document.getElementById("reader");
  const method = document.getElementById("inputMethod");
  const button = document.getElementById("manualButton");
  const input = document.getElementById("doNumber");

  if (reader) reader.style.display = "none";

  if (method) {
    method.textContent = "Metode input: MANUAL";
  }

  if (input) {
    input.placeholder = "Ketik DO Number secara manual";
    input.focus();
  }

  if (button) {
    button.textContent = "KEMBALI KE SCAN";
    button.onclick = returnToScan;
  }

  if (["selfpickup", "do-balik-dokumentasi"].includes(currentMenu)) {
    renderManualSelfPickupControls();
  }
}


// ==================================================
// 46. DOKUMENTASI SELF PICKUP MODE MANUAL
// ==================================================

function renderManualSelfPickupControls() {

  const isDoBalik = currentMenu === "do-balik-dokumentasi";

  if (
    document.getElementById("manualSelfPickupControls")
  ) return;

  const manualButton = document.getElementById("manualButton");

  if (!manualButton) return;

  const section = document.createElement("div");

  section.id = "manualSelfPickupControls";

  section.style.cssText = `
    margin-top:20px;
    padding-top:15px;
    border-top:1px solid #ddd;
  `;

  section.innerHTML = `
    <h3>${isDoBalik ? "Dokumentasi DO Balik" : "Dokumentasi Self Pickup"}</h3>

    <p>
      ${isDoBalik
        ? "Ambil foto bukti DO balik. Minimal satu foto wajib disertakan; PDF boleh menjadi lampiran tambahan."
        : "Ambil foto menggunakan kamera bawaan HP atau pilih foto/PDF dari perangkat."}
    </p>

    <input
      type="file"
      id="cameraAttachment"
      accept="image/*"
      capture="environment"
      style="display:none"
    >

    <button
      type="button"
      id="capturePhotoButton"
      style="
        display:block;
        width:100%;
        box-sizing:border-box;
        background:#C62828;
        color:white;
        padding:14px;
        border:0;
        border-radius:7px;
        font-weight:bold;
        margin:12px 0;
      "
    >
      AMBIL FOTO
    </button>

    <label
      style="
        display:flex;
        align-items:center;
        justify-content:center;
        width:100%;
        min-height:50px;
        box-sizing:border-box;
        background:#444;
        color:white;
        padding:14px;
        border-radius:7px;
        cursor:pointer;
        text-align:center;
        font-weight:bold;
        margin:12px 0;
      "
    >
      UPLOAD FOTO / PDF

      <input
        type="file"
        id="galleryAttachment"
        accept="image/jpeg,image/png,image/webp,application/pdf,.pdf"
        multiple
        hidden
      >
    </label>

    <p id="cameraStatus" style="color:#555">
      Kamera akan dibuka melalui aplikasi kamera bawaan HP.
    </p>

    <div
      id="attachmentPreviewList"
      style="
        display:grid;
        grid-template-columns:repeat(2,minmax(0,1fr));
        gap:10px;
      "
    ></div>

    <p id="attachmentStatus">Lampiran: 0/10</p>

    <label>Remarks</label>

    <textarea
      id="remarks"
      placeholder="Keterangan (opsional)"
      style="width:100%;box-sizing:border-box"
    ></textarea>

    <button
      id="saveButton"
      type="button"
      style="width:100%;margin-top:15px"
    >
      ${isDoBalik ? "SIMPAN DOKUMENTASI DO BALIK" : "SIMPAN TRANSAKSI"}
    </button>

    <p id="saveStatus"></p>
  `;

  manualButton.insertAdjacentElement("afterend", section);

  document.getElementById("cameraAttachment").addEventListener(
    "change",
    handleAttachments
  );

  document.getElementById("galleryAttachment").addEventListener(
    "change",
    handleAttachments
  );

  document.getElementById("capturePhotoButton").onclick = () => {

    if (selectedAttachments.length >= MAX_ATTACHMENTS) {
      showToast("Maksimal 10 lampiran.", "error");
      return;
    }

    document.getElementById("cameraAttachment").click();
  };

  document.getElementById("saveButton").onclick = () => {
    submitScan(currentMenu);
  };

  renderAttachmentPreviews();
  restoreLocalLogisticAttachmentDraft(currentMenu, document.getElementById("doNumber")?.value || "");
}


// ==================================================
// 47. KEMBALI KE SCAN SELF PICKUP
// ==================================================

async function returnToScan() {

  await stopScanner();

  const input = document.getElementById("doNumber");

  if (input) input.value = "";

  inputMethod = "MANUAL";

  renderScanScreen();

  const doInput = document.getElementById("doNumber");

  if (doInput) doInput.focus();
}


// ==================================================
// 48. HALAMAN DOKUMENTASI SELF PICKUP
// ==================================================

async function openSelfPickupDocumentation() {

  const isDoBalik = currentMenu === "do-balik-dokumentasi";
  const documentationTitle = isDoBalik
    ? "Dokumentasi DO Balik"
    : "Dokumentasi Self Pickup";
  const submitMenuId = currentMenu;

  const doInput = document.getElementById("doNumber");

  const doNumber = doInput
    ? doInput.value.trim()
    : "";

  if (!doNumber) {
    showToast("DO Number belum tersedia.", "error");
    return;
  }

  currentStep = "documentation";

  main.innerHTML = `
    <section
      class="form-scan"
      style="max-width:550px;margin:auto;padding:15px"
    >

      <button
        type="button"
        onclick="goHome()"
      >
        ← Kembali
      </button>

      <h2>${escapeHTML(documentationTitle)}</h2>

      <div
        style="
          background:#f5f5f5;
          padding:12px;
          border-radius:8px;
          margin:12px 0;
        "
      >
        <strong>DO Number</strong>

        <p style="font-size:18px;margin:5px 0">
          ${escapeHTML(doNumber)}
        </p>

        <p>Metode input: ${inputMethod}</p>
      </div>

      <input
        type="hidden"
        id="doNumber"
        value="${escapeHTML(doNumber)}"
      >

      <h3>Dokumentasi DO</h3>

      <p>
        ${isDoBalik
          ? "Ambil foto bukti DO balik. Minimal satu foto wajib disertakan; PDF boleh menjadi lampiran tambahan."
          : "Ambil foto menggunakan kamera bawaan HP atau pilih foto/PDF dari perangkat."}
      </p>

      <input
        type="file"
        id="cameraAttachment"
        accept="image/*"
        capture="environment"
        style="display:none"
      >

      <button
        type="button"
        id="capturePhotoButton"
        style="
          display:block;
          width:100%;
          box-sizing:border-box;
          background:#C62828;
          color:white;
          padding:14px;
          border:0;
          border-radius:7px;
          font-weight:bold;
          margin:12px 0;
        "
      >
        AMBIL FOTO
      </button>

      <label
        style="
          display:flex;
          align-items:center;
          justify-content:center;
          width:100%;
          min-height:50px;
          box-sizing:border-box;
          background:#444;
          color:white;
          padding:14px;
          border-radius:7px;
          cursor:pointer;
          text-align:center;
          font-weight:bold;
          margin:12px 0;
        "
      >
        UPLOAD FOTO / PDF

        <input
          type="file"
          id="galleryAttachment"
          accept="image/jpeg,image/png,image/webp,application/pdf,.pdf"
          multiple
          hidden
        >
      </label>

      <p id="cameraStatus" style="color:#555">
        Kamera akan dibuka melalui aplikasi kamera bawaan HP.
      </p>

      <div
        id="attachmentPreviewList"
        style="
          display:grid;
          grid-template-columns:repeat(2,minmax(0,1fr));
          gap:10px;
        "
      ></div>

      <p id="attachmentStatus">Lampiran: 0/10</p>

      <label>Remarks</label>

      <textarea
        id="remarks"
        placeholder="Keterangan (opsional)"
        style="width:100%;box-sizing:border-box"
      ></textarea>

      <button
        id="saveButton"
        type="button"
        style="width:100%;margin-top:15px"
      >
        ${isDoBalik ? "SIMPAN DOKUMENTASI DO BALIK" : "SIMPAN TRANSAKSI"}
      </button>

      <p id="saveStatus"></p>

    </section>
  `;

  document.getElementById("cameraAttachment").addEventListener(
    "change",
    handleAttachments
  );

  document.getElementById("galleryAttachment").addEventListener(
    "change",
    handleAttachments
  );

  document.getElementById("capturePhotoButton").onclick = () => {

    if (selectedAttachments.length >= MAX_ATTACHMENTS) {
      showToast("Maksimal 10 lampiran.", "error");
      return;
    }

    document.getElementById("cameraAttachment").click();
  };

  document.getElementById("saveButton").onclick = () => {
    submitScan(submitMenuId);
  };

  renderAttachmentPreviews();
  await restoreLocalLogisticAttachmentDraft(submitMenuId, doNumber);
}


// ==================================================
// 49. BERSIHKAN LAMPIRAN
// ==================================================

function clearSelectedAttachments() {

  selectedAttachments.forEach(item => {

    if (item.previewUrl) {
      URL.revokeObjectURL(item.previewUrl);
    }
  });

  selectedAttachments = [];
}


// SANY Logistic QC-style attachment engine (Self Pickup + DO Balik only).
const LOGISTIC_ATTACHMENT_DRAFT_STORE = 'attachmentDrafts';
const LOGISTIC_ATTACHMENT_FILE_STORE = 'attachments';
const LOGISTIC_ATTACHMENT_WORKERS = 8;
const LOGISTIC_ATTACHMENT_COMPRESSION = Object.freeze({
  maxDimension: 1600, jpegQuality: 0.72, maxParallelPreparations: 2,
  minimumSavingBytes: 32 * 1024, minimumSavingRatio: 0.05
});
let currentAttachmentDraft = null;
let logisticAttachmentCompressionActive = 0;
const logisticAttachmentCompressionWaiters = [];
let logisticAttachmentUploadRunnerPromise = null;
const logisticAttachmentSessionPromises = new Map();
let logisticAttachmentAddChain = Promise.resolve();
const logisticPendingAttachmentAddTasks = new Set();
const logisticDynamicUploadQueue = [];
const logisticDynamicQueuedIds = new Set();
const logisticDynamicInFlightIds = new Set();
const logisticDynamicQueueWaiters = new Set();
let logisticDynamicQueueVersion = 0;
let logisticDynamicActiveWorkers = 0;
const LOGISTIC_ATTACHMENT_IDLE_GRACE_MS = 500;

function createLogisticAttachmentId(prefix) {
  const bytes = new Uint8Array(16);
  if (window.crypto?.getRandomValues) window.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return (prefix || 'log') + '-' + Array.from(bytes).map(v => v.toString(16).padStart(2, '0')).join('');
}

function logisticAttachmentIDBRequest(storeName, mode, operation) {
  return openBatchDatabase().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    let request;
    let result;
    try { request = operation(tx.objectStore(storeName)); }
    catch (error) { reject(error); return; }
    if (request) {
      request.onsuccess = () => { result = request.result; };
      request.onerror = () => reject(request.error || new Error('Operasi IndexedDB lampiran gagal.'));
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('Transaksi IndexedDB lampiran gagal.'));
    tx.onabort = () => reject(tx.error || new Error('Transaksi IndexedDB lampiran dibatalkan.'));
  }));
}
function putLogisticAttachmentDraft(v) { return logisticAttachmentIDBRequest(LOGISTIC_ATTACHMENT_DRAFT_STORE, 'readwrite', s => s.put(v)); }
function getAllLogisticAttachmentDrafts() { return logisticAttachmentIDBRequest(LOGISTIC_ATTACHMENT_DRAFT_STORE, 'readonly', s => s.getAll()); }
function deleteLogisticAttachmentDraft(id) { return logisticAttachmentIDBRequest(LOGISTIC_ATTACHMENT_DRAFT_STORE, 'readwrite', s => s.delete(id)); }
function putLogisticAttachmentFile(v) { return logisticAttachmentIDBRequest(LOGISTIC_ATTACHMENT_FILE_STORE, 'readwrite', s => s.put(v)); }
function getLogisticAttachmentFiles(id) { return logisticAttachmentIDBRequest(LOGISTIC_ATTACHMENT_FILE_STORE, 'readonly', s => s.index('draftId').getAll(id)); }
function deleteLogisticAttachmentFile(id) { return logisticAttachmentIDBRequest(LOGISTIC_ATTACHMENT_FILE_STORE, 'readwrite', s => s.delete(id)); }

function getLogisticAttachmentFormValues() {
  return {
    doNumber: String(document.getElementById('doNumber')?.value || '').trim(),
    remarks: String(document.getElementById('remarks')?.value || '').trim()
  };
}

async function ensureLogisticAttachmentDraft(menu, doNumber) {
  const ownerEmail = String(auth.currentUser?.email || currentUser?.email || '').trim().toLowerCase();
  if (!ownerEmail) throw new Error('Sesi login tidak ditemukan. Silakan login kembali.');
  const normalizedDO = normalizeDONumber(doNumber);

  if (currentAttachmentDraft && currentAttachmentDraft.menu === menu && currentAttachmentDraft.ownerEmail === ownerEmail &&
      !['FINALIZED', 'REJECTED'].includes(String(currentAttachmentDraft.status || '').toUpperCase())) {
    const existingDO = normalizeDONumber(currentAttachmentDraft.doNumber);
    if (currentAttachmentDraft.serverSessionId && normalizedDO && existingDO !== normalizedDO) {
      throw new Error('Ada transaksi dokumentasi yang belum selesai untuk DO ' + currentAttachmentDraft.doNumber + '. Selesaikan transaksi tersebut terlebih dahulu.');
    }
    // A local-only draft without a DO can be bound when the PIC enters it later.
    if (!currentAttachmentDraft.serverSessionId && existingDO && normalizedDO && existingDO !== normalizedDO) {
      // Keep the previous unsent draft safely in IndexedDB, but do not mix its files with the new DO.
      clearSelectedAttachments();
      currentAttachmentDraft = null;
    } else {
      if (normalizedDO) currentAttachmentDraft.doNumber = String(doNumber).trim();
      else if (currentAttachmentDraft.doNumber) {
        const doInput = document.getElementById('doNumber');
        if (doInput) doInput.value = currentAttachmentDraft.doNumber;
      }
      const remarksInput = document.getElementById('remarks');
      if (remarksInput && remarksInput.dataset.logisticAttachmentDraft !== currentAttachmentDraft.draftId) {
        remarksInput.value = currentAttachmentDraft.remarks || '';
        remarksInput.dataset.logisticAttachmentDraft = currentAttachmentDraft.draftId;
      }
      if (currentAttachmentDraft.inputMethod) inputMethod = currentAttachmentDraft.inputMethod;
      currentAttachmentDraft.remarks = remarksInput ? remarksInput.value : currentAttachmentDraft.remarks;
      currentAttachmentDraft.inputMethod = inputMethod;
      currentAttachmentDraft.updatedAt = new Date().toISOString();
      await putLogisticAttachmentDraft(currentAttachmentDraft);
      return currentAttachmentDraft;
    }
  }

  const drafts = await getAllLogisticAttachmentDrafts();
  const active = drafts.filter(d => d.ownerEmail === ownerEmail && d.menu === menu && !['FINALIZED', 'REJECTED'].includes(String(d.status || '').toUpperCase()));
  const candidates = (normalizedDO ? active.filter(d => normalizeDONumber(d.doNumber) === normalizedDO) : active)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  if (candidates.length) {
    currentAttachmentDraft = candidates[0];
    const doInput = document.getElementById('doNumber');
    if (!normalizedDO && currentAttachmentDraft.doNumber && doInput) doInput.value = currentAttachmentDraft.doNumber;
    const remarksInput = document.getElementById('remarks');
    if (remarksInput) {
      remarksInput.value = currentAttachmentDraft.remarks || '';
      remarksInput.dataset.logisticAttachmentDraft = currentAttachmentDraft.draftId;
    }
    if (currentAttachmentDraft.inputMethod) inputMethod = currentAttachmentDraft.inputMethod;
    const files = await getLogisticAttachmentFiles(currentAttachmentDraft.draftId);
    clearSelectedAttachments();
    files.sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
    for (const record of files) {
      if (!record.blob?.size) continue;
      if (record.status === 'UPLOADING') record.status = 'PENDING';
      const file = record.blob instanceof File ? record.blob : new File([record.blob], record.fileName || 'attachment', {
        type: record.originalMimeType || record.mimeType || 'application/octet-stream',
        lastModified: Number(record.lastModified || Date.now())
      });
      selectedAttachments.push({ file, attachmentId: record.attachmentId, sequence: Number(record.sequence || 0), status: record.status || 'LOCAL', error: record.error || '', previewUrl: URL.createObjectURL(file) });
      await putLogisticAttachmentFile(record);
    }
    await putLogisticAttachmentDraft(currentAttachmentDraft);
    renderAttachmentPreviews();
    if (files.length && document.getElementById('saveStatus')) document.getElementById('saveStatus').textContent = 'Draft dokumentasi sebelumnya dipulihkan dari penyimpanan lokal.';
    return currentAttachmentDraft;
  }

  currentAttachmentDraft = {
    draftId: createLogisticAttachmentId('logdraft'), ownerEmail, menu,
    doNumber: String(doNumber || '').trim(), remarks: getLogisticAttachmentFormValues().remarks,
    inputMethod, serverSessionId: '', status: 'DRAFT',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  const remarksInput = document.getElementById('remarks');
  if (remarksInput) remarksInput.dataset.logisticAttachmentDraft = currentAttachmentDraft.draftId;
  await putLogisticAttachmentDraft(currentAttachmentDraft);
  return currentAttachmentDraft;
}

async function restoreLocalLogisticAttachmentDraft(menu, doNumber) {
  try {
    const draft = await ensureLogisticAttachmentDraft(menu, doNumber);
    renderAttachmentPreviews();
    const records = await getLogisticAttachmentFiles(draft.draftId);
    if (draft.serverSessionId) {
      // Reconcile only after a page/session restore, not on every normal upload run.
      draft.reconcileOnResume = true;
      await putLogisticAttachmentDraft(draft);
    }
    if (records.some(record => ['LOCAL', 'PENDING', 'UPLOADING'].includes(record.status))) {
      // Match QC: a recovered draft resumes upload automatically without waiting for Save.
      startLogisticAttachmentUploadPipeline(false).catch(error => {
        console.warn('[SANY Logistic] Background upload resume deferred:', error);
      });
    }
  } catch (error) {
    console.warn('[SANY Logistic] Draft attachment restore deferred:', error);
    const status = document.getElementById('saveStatus');
    if (status) status.textContent = 'Draft sebelumnya belum dapat dipulihkan: ' + error.message;
  }
}

async function saveLogisticAttachmentSelection(file) {
  const values = getLogisticAttachmentFormValues();
  const draft = await ensureLogisticAttachmentDraft(currentMenu, values.doNumber);
  const total = selectedAttachments.reduce((sum, x) => sum + Number(x.file?.size || 0), 0);
  if (!file?.size) throw new Error('File kosong atau tidak dapat dibaca.');
  if (!ALLOWED_TYPES.includes(file.type)) throw new Error('Format tidak didukung: ' + file.name);
  if (file.size > MAX_FILE_SIZE) throw new Error(file.name + ' melebihi batas 5 MB.');
  if (selectedAttachments.length >= MAX_ATTACHMENTS) throw new Error('Maksimal 10 lampiran.');
  if (total + file.size > MAX_TOTAL_SIZE) throw new Error('Total lampiran maksimal 20 MB.');
  const existingRecords = await getLogisticAttachmentFiles(draft.draftId);
  const usedSequences = new Set(existingRecords
    .filter(item => item.status !== 'CANCELLED')
    .map(item => Number(item.sequence || 0)));
  let nextSequence = 1;
  while (usedSequences.has(nextSequence) && nextSequence <= MAX_ATTACHMENTS) nextSequence++;
  if (nextSequence > MAX_ATTACHMENTS) throw new Error('Maksimal 10 lampiran.');
  const record = {
    attachmentId: createLogisticAttachmentId('logfile'), draftId: draft.draftId,
    sequence: nextSequence, fileName: file.name,
    originalMimeType: file.type, originalFileSize: file.size,
    lastModified: Number(file.lastModified || Date.now()), blob: file,
    status: 'LOCAL', error: '', uploadPrepared: false, uploadBlob: null,
    uploadFileName: '', uploadMimeType: '', uploadFileSize: 0,
    compressionApplied: false, compressionMs: 0, fileId: '', fileUrl: '',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  await putLogisticAttachmentFile(record);
  selectedAttachments.push({ file, attachmentId: record.attachmentId, sequence: record.sequence, status: 'LOCAL', error: '', previewUrl: URL.createObjectURL(file) });
  draft.updatedAt = new Date().toISOString();
  await putLogisticAttachmentDraft(draft);
}

function setLogisticAttachmentFormLocked(locked) {
  ['capturePhotoButton', 'cameraAttachment', 'galleryAttachment'].forEach(id => {
    const element = document.getElementById(id);
    if (element) element.disabled = Boolean(locked);
  });
  document.querySelectorAll('#attachmentPreviewList button').forEach(button => { button.disabled = Boolean(locked); });
}

async function withLogisticAttachmentCompressionSlot(task) {
  if (logisticAttachmentCompressionActive < LOGISTIC_ATTACHMENT_COMPRESSION.maxParallelPreparations) logisticAttachmentCompressionActive++;
  else await new Promise(resolve => logisticAttachmentCompressionWaiters.push(resolve));
  try { return await task(); }
  finally {
    const next = logisticAttachmentCompressionWaiters.shift();
    if (next) next(); else logisticAttachmentCompressionActive = Math.max(0, logisticAttachmentCompressionActive - 1);
  }
}

function logisticAttachmentCompressedName(name) {
  const value = String(name || 'attachment').trim() || 'attachment';
  return (value.replace(/\.[^./\\]+$/, '') || 'attachment') + '.jpg';
}

async function prepareLogisticAttachmentForUpload(record) {
  const original = record.blob;
  const originalName = record.fileName || 'attachment';
  const originalMime = String(record.originalMimeType || original.type || '').toLowerCase();
  const originalSize = Number(record.originalFileSize || original.size || 0);
  if (record.uploadPrepared) {
    const blob = record.uploadBlob?.size ? record.uploadBlob : original;
    return { blob, fileName: record.uploadFileName || originalName, mimeType: record.uploadMimeType || originalMime,
      uploadSize: Number(record.uploadFileSize || blob.size), compressionApplied: Boolean(record.compressionApplied) };
  }
  let artifact = { blob: original, fileName: originalName, mimeType: originalMime, uploadSize: originalSize, compressionApplied: false };
  if (originalMime.startsWith('image/')) {
    artifact = await withLogisticAttachmentCompressionSlot(async () => {
      const started = performance.now();
      let bitmap = null, canvas = null;
      try {
        if (typeof createImageBitmap !== 'function') return artifact;
        bitmap = await createImageBitmap(original);
        const maxSide = Math.max(bitmap.width, bitmap.height);
        if (!maxSide) return artifact;
        const scale = Math.min(1, LOGISTIC_ATTACHMENT_COMPRESSION.maxDimension / maxSide);
        canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return artifact;
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const compressed = await new Promise((resolve, reject) => canvas.toBlob(
          blob => blob ? resolve(blob) : reject(new Error('Canvas gagal menghasilkan JPEG.')),
          'image/jpeg', LOGISTIC_ATTACHMENT_COMPRESSION.jpegQuality
        ));
        const savedBytes = originalSize - compressed.size;
        const required = Math.max(LOGISTIC_ATTACHMENT_COMPRESSION.minimumSavingBytes, Math.round(originalSize * LOGISTIC_ATTACHMENT_COMPRESSION.minimumSavingRatio));
        if (savedBytes < required) return artifact;
        return { blob: compressed, fileName: logisticAttachmentCompressedName(originalName), mimeType: 'image/jpeg', uploadSize: compressed.size, compressionApplied: true, compressionMs: Math.round(performance.now() - started) };
      } catch (error) {
        console.warn('[SANY Logistic] Photo compression fallback:', error);
        return artifact;
      } finally {
        if (bitmap?.close) bitmap.close();
        if (canvas) { canvas.width = 0; canvas.height = 0; }
      }
    });
  }
  record.uploadPrepared = true;
  record.uploadBlob = artifact.compressionApplied ? artifact.blob : null;
  record.uploadFileName = artifact.fileName;
  record.uploadMimeType = artifact.mimeType;
  record.uploadFileSize = artifact.uploadSize;
  record.compressionApplied = artifact.compressionApplied;
  record.compressionMs = artifact.compressionMs || 0;
  await putLogisticAttachmentFile(record);
  return artifact;
}

async function uploadOneLogisticAttachment(record, sessionId, token) {
  const selected = selectedAttachments.find(item => item.attachmentId === record.attachmentId);
  const startedAt = performance.now();
  let encodeMs = 0;
  let apiRoundTripMs = 0;
  let artifact = null;
  try {
    if (!record.blob?.size) throw new Error('File asli tidak tersedia di perangkat. Pilih ulang lampiran.');
    record.status = 'UPLOADING'; record.error = '';
    await putLogisticAttachmentFile(record);
    if (selected) { selected.status = 'UPLOADING'; selected.error = ''; }
    scheduleLogisticAttachmentPreviewRender();
    artifact = await prepareLogisticAttachmentForUpload(record);
    if (!artifact.blob?.size || artifact.uploadSize > MAX_FILE_SIZE) throw new Error('Ukuran lampiran setelah persiapan melebihi 5 MB.');
    const encodeStartedAt = performance.now();
    const base64 = await readFileBase64(artifact.blob);
    encodeMs = Math.round(performance.now() - encodeStartedAt);
    const payload = {
      action: 'UPLOAD_LOGISTIC_ATTACHMENT', idToken: token, sessionId,
      attachmentId: record.attachmentId, sequence: Number(record.sequence || 1),
      fileName: artifact.fileName, mimeType: artifact.mimeType,
      fileSize: artifact.uploadSize, base64
    };
    const apiStartedAt = performance.now();
    let response = await callAppsScript(payload);
    apiRoundTripMs = Math.round(performance.now() - apiStartedAt);
    if (!response.success) throw new Error(response.message || 'Upload lampiran gagal.');
    let upload = response.attachment || {};
    for (let attempt = 0; upload.inProgress && attempt < 4; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      const retryStartedAt = performance.now();
      response = await callAppsScript(payload);
      apiRoundTripMs += Math.round(performance.now() - retryStartedAt);
      if (!response.success) throw new Error(response.message || 'Upload lampiran gagal.');
      upload = response.attachment || {};
    }
    if (!upload.fileId || upload.status !== 'UPLOADED') throw new Error(upload.message || 'Backend belum mengonfirmasi file tersimpan.');
    record.status = 'UPLOADED'; record.fileId = upload.fileId; record.fileUrl = upload.fileUrl || '';
    record.uploadedAt = new Date().toISOString(); record.error = '';
    await putLogisticAttachmentFile(record);
    if (selected) { selected.status = 'UPLOADED'; selected.error = ''; }
    scheduleLogisticAttachmentPreviewRender();
    const metrics = {
      attachmentId: record.attachmentId,
      originalBytes: Number(record.originalFileSize || record.blob.size || 0),
      uploadBytes: Number(artifact.uploadSize || 0),
      compressionApplied: Boolean(artifact.compressionApplied),
      compressionMs: Number(record.compressionMs || 0),
      encodeMs: encodeMs,
      apiRoundTripMs: apiRoundTripMs,
      serverDurationMs: Number(upload.durationMs || 0),
      transport: response.__clientTransport || null,
      totalMs: Math.round(performance.now() - startedAt)
    };
    console.info('[SANY Logistic] Attachment upload completed', metrics);
    return Object.assign({ success: true, attachmentId: record.attachmentId }, metrics);
  } catch (error) {
    record.status = 'FAILED'; record.error = String(error.message || error).slice(0, 400);
    record.updatedAt = new Date().toISOString();
    await putLogisticAttachmentFile(record);
    if (selected) { selected.status = 'FAILED'; selected.error = record.error; }
    scheduleLogisticAttachmentPreviewRender();
    console.error('[SANY Logistic] Attachment upload failed:', record.attachmentId, error);
    return { success: false, attachmentId: record.attachmentId, message: record.error };
  }
}

async function syncLogisticAttachmentSessionStatus(draft, token) {
  if (!draft.serverSessionId) return null;
  const response = await callAppsScript({
    action: 'GET_LOGISTIC_ATTACHMENT_SESSION_STATUS',
    idToken: token,
    sessionId: draft.serverSessionId
  });
  if (!response.success || !response.found) return null;
  const remote = new Map((response.attachments || []).map(item => [item.attachmentId, item]));
  const local = await getLogisticAttachmentFiles(draft.draftId);
  for (const record of local) {
    const server = remote.get(record.attachmentId);
    if (server?.status === 'UPLOADED' && server.fileId) {
      record.status = 'UPLOADED';
      record.fileId = server.fileId;
      record.fileUrl = server.fileUrl || '';
      record.error = '';
      await putLogisticAttachmentFile(record);
      const selected = selectedAttachments.find(item => item.attachmentId === record.attachmentId);
      if (selected) { selected.status = 'UPLOADED'; selected.error = ''; }
    } else if (String(server?.status || '').toUpperCase() === 'CANCELLED') {
      const selectedIndex = selectedAttachments.findIndex(item => item.attachmentId === record.attachmentId);
      if (selectedIndex >= 0) {
        const selected = selectedAttachments[selectedIndex];
        if (selected.previewUrl) URL.revokeObjectURL(selected.previewUrl);
        selectedAttachments.splice(selectedIndex, 1);
      }
      await deleteLogisticAttachmentFile(record.attachmentId);
    } else if (['UPLOADING', 'FAILED'].includes(String(server?.status || '').toUpperCase()) && record.blob?.size) {
      record.status = 'PENDING';
      record.error = '';
      await putLogisticAttachmentFile(record);
      const selected = selectedAttachments.find(item => item.attachmentId === record.attachmentId);
      if (selected) { selected.status = 'PENDING'; selected.error = ''; }
    }
  }
  scheduleLogisticAttachmentPreviewRender();
  return response;
}

async function ensureLogisticAttachmentServerSession(draft, token) {
  const values = getLogisticAttachmentFormValues();
  const response = await callAppsScript({
    action: 'CREATE_LOGISTIC_ATTACHMENT_SESSION',
    idToken: token,
    draftId: draft.draftId,
    menu: draft.menu,
    doNumber: values.doNumber || draft.doNumber,
    remarks: values.remarks || '',
    inputMethod: inputMethod
  });
  if (!response.success) throw new Error(response.message || 'Gagal membuat sesi upload.');
  if (response.session?.status === 'FINALIZED') {
    return { finalized: true, session: response.session, result: response.finalized || null };
  }
  const sessionId = response.session?.sessionId || draft.serverSessionId;
  if (!sessionId) throw new Error('Server tidak mengembalikan Session ID.');
  draft.serverSessionId = sessionId;
  draft.doNumber = String(values.doNumber || draft.doNumber || '').trim();
  draft.remarks = values.remarks || '';
  draft.inputMethod = inputMethod;
  draft.status = 'UPLOADING';
  draft.updatedAt = new Date().toISOString();
  await putLogisticAttachmentDraft(draft);
  return { finalized: false, session: response.session, sessionId };
}

function signalLogisticAttachmentQueueChange() {
  logisticDynamicQueueVersion++;
  const waiters = Array.from(logisticDynamicQueueWaiters);
  logisticDynamicQueueWaiters.clear();
  waiters.forEach(wake => wake());
}

function waitForLogisticAttachmentQueueChange(timeoutMs) {
  return new Promise(resolve => {
    let timer = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      logisticDynamicQueueWaiters.delete(finish);
      if (timer) window.clearTimeout(timer);
      resolve();
    };
    logisticDynamicQueueWaiters.add(finish);
    timer = window.setTimeout(finish, Math.max(50, Number(timeoutMs) || 300));
  });
}

function enqueueLogisticAttachmentRecord(record, sessionId, token) {
  if (!record || !record.attachmentId || !record.blob?.size || !sessionId || !token) return false;
  if (record.status !== 'PENDING') return false;
  if (logisticDynamicQueuedIds.has(record.attachmentId) || logisticDynamicInFlightIds.has(record.attachmentId)) return false;
  logisticDynamicQueuedIds.add(record.attachmentId);
  // Each queue item carries its own session/auth context. This prevents an
  // upload from an earlier menu being sent into a newer menu's session.
  logisticDynamicUploadQueue.push({ record, sessionId, token });
  signalLogisticAttachmentQueueChange();
  return true;
}

async function runLogisticAttachmentWorkers(statusElement) {
  const startedAt = performance.now();
  const stats = { total: 0, succeeded: 0, failed: 0, maxConcurrent: 0, totalApiMs: 0, totalServerMs: 0, totalSubmitToMessageMs: 0, totalEncodeMs: 0, totalCompressionMs: 0 };

  async function workerLoop() {
    while (true) {
      let job = null;
      while (logisticDynamicUploadQueue.length && !job) {
        const candidate = logisticDynamicUploadQueue.shift();
        if (!candidate || !candidate.record) continue;
        const attachmentId = candidate.record.attachmentId;
        logisticDynamicQueuedIds.delete(attachmentId);
        if (logisticDynamicInFlightIds.has(attachmentId)) continue;
        logisticDynamicInFlightIds.add(attachmentId);
        job = candidate;
      }

      if (job) {
        const record = job.record;
        logisticDynamicActiveWorkers++;
        stats.total++;
        stats.maxConcurrent = Math.max(stats.maxConcurrent, logisticDynamicActiveWorkers);
        signalLogisticAttachmentQueueChange();
        let result;
        try {
          result = await uploadOneLogisticAttachment(record, job.sessionId, job.token);
        } catch (error) {
          result = { success: false, message: String(error.message || error) };
        } finally {
          logisticDynamicActiveWorkers = Math.max(0, logisticDynamicActiveWorkers - 1);
          logisticDynamicInFlightIds.delete(record.attachmentId);
          signalLogisticAttachmentQueueChange();
        }
        if (result.success) {
          stats.succeeded++;
          stats.totalApiMs += Number(result.apiRoundTripMs || 0);
          stats.totalServerMs += Number(result.serverDurationMs || 0);
          stats.totalSubmitToMessageMs += Number(result.transport?.submitToMessageMs || 0);
          stats.totalEncodeMs += Number(result.encodeMs || 0);
          stats.totalCompressionMs += Number(result.compressionMs || 0);
        } else stats.failed++;
        if (currentAttachmentDraft?.draftId === record.draftId) {
          const currentStatus = document.getElementById('saveStatus');
          if (currentStatus) currentStatus.textContent = `Upload otomatis · ${stats.succeeded} tersimpan · ${logisticDynamicActiveWorkers} sedang diproses · ${stats.failed} gagal.`;
        }
        scheduleLogisticAttachmentPreviewRender();
        continue;
      }

      // Like QC, workers remain available briefly for the next camera capture.
      const observedVersion = logisticDynamicQueueVersion;
      if (logisticDynamicActiveWorkers === 0) {
        await waitForLogisticAttachmentQueueChange(LOGISTIC_ATTACHMENT_IDLE_GRACE_MS);
        if (!logisticDynamicUploadQueue.length && logisticDynamicActiveWorkers === 0 &&
            logisticDynamicQueueVersion === observedVersion) return;
      } else {
        await waitForLogisticAttachmentQueueChange(300);
      }
    }
  }

  await Promise.all(Array.from({ length: LOGISTIC_ATTACHMENT_WORKERS }, () => workerLoop()));
  console.info('[SANY Logistic] Dynamic attachment queue completed', {
    processed: stats.total,
    succeeded: stats.succeeded,
    failed: stats.failed,
    concurrencyLimit: LOGISTIC_ATTACHMENT_WORKERS,
    maxConcurrentObserved: stats.maxConcurrent,
    averageApiRoundTripMs: stats.succeeded ? Math.round(stats.totalApiMs / stats.succeeded) : 0,
    averageServerDurationMs: stats.succeeded ? Math.round(stats.totalServerMs / stats.succeeded) : 0,
    averageSubmitToMessageMs: stats.succeeded ? Math.round(stats.totalSubmitToMessageMs / stats.succeeded) : 0,
    averageBase64EncodeMs: stats.succeeded ? Math.round(stats.totalEncodeMs / stats.succeeded) : 0,
    averageCompressionMs: stats.succeeded ? Math.round(stats.totalCompressionMs / stats.succeeded) : 0,
    durationMs: Math.round(performance.now() - startedAt)
  });
  return stats;
}

async function getLogisticAttachmentSessionContext(draft, token) {
  if (draft.serverSessionId) return { sessionId: draft.serverSessionId, existing: true };
  const key = String(draft.draftId || '');
  let promise = logisticAttachmentSessionPromises.get(key);
  if (!promise) {
    promise = ensureLogisticAttachmentServerSession(draft, token);
    logisticAttachmentSessionPromises.set(key, promise);
    promise.finally(() => {
      if (logisticAttachmentSessionPromises.get(key) === promise) logisticAttachmentSessionPromises.delete(key);
    }).catch(() => {});
  }
  const result = await promise;
  if (result.finalized) return result;
  return { sessionId: result.sessionId, existing: Boolean(result.session?.status) };
}

async function startLogisticAttachmentUploadPipeline(retryFailed = false) {
  if (!currentAttachmentDraft || !auth.currentUser) return;
  const values = getLogisticAttachmentFormValues();
  if (!values.doNumber) {
    const status = document.getElementById('saveStatus');
    if (status) status.textContent = 'Lampiran tersimpan di perangkat. Isi DO Number untuk memulai upload otomatis.';
    return;
  }

  const draft = await ensureLogisticAttachmentDraft(currentAttachmentDraft.menu, values.doNumber);
  const token = await auth.currentUser.getIdToken();
  const status = document.getElementById('saveStatus');
  if (status) status.textContent = 'Menyiapkan sesi dokumentasi untuk upload otomatis...';

  const sessionContext = await getLogisticAttachmentSessionContext(draft, token);
  if (sessionContext.finalized) {
    throw new Error('Sesi dokumentasi ini sudah difinalisasi. Periksa transaksi sebelum menambahkan lampiran baru.');
  }
  const sessionId = sessionContext.sessionId;
  if (!sessionId) throw new Error('Session ID belum tersedia.');

  // A status request is only needed after a PWA/page recovery, where the last
  // request may have reached Drive even if its response did not reach the PDA.
  if (draft.reconcileOnResume) {
    await syncLogisticAttachmentSessionStatus(draft, token).catch(error => {
      console.warn('[SANY Logistic] Upload status reconciliation deferred:', error);
    });
    draft.reconcileOnResume = false;
    await putLogisticAttachmentDraft(draft);
  }

  const records = await getLogisticAttachmentFiles(draft.draftId);
  records.sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
  for (const record of records) {
    const isRetryable = retryFailed && record.status === 'FAILED' && record.blob?.size;
    const needsUpload = ['LOCAL', 'PENDING', 'UPLOADING'].includes(record.status) || isRetryable;
    if (!needsUpload) continue;
    if (record.status === 'UPLOADING' && logisticDynamicInFlightIds.has(record.attachmentId)) continue;
    record.status = 'PENDING';
    record.error = '';
    await putLogisticAttachmentFile(record);
    const selected = selectedAttachments.find(item => item.attachmentId === record.attachmentId);
    if (selected) { selected.status = 'PENDING'; selected.error = ''; }
    enqueueLogisticAttachmentRecord(record, sessionId, token);
  }
  retryFailed = false;
  signalLogisticAttachmentQueueChange();

  if (!logisticDynamicUploadQueue.length && !logisticAttachmentUploadRunnerPromise) {
    const finalRecords = await getLogisticAttachmentFiles(draft.draftId);
    const uploaded = finalRecords.filter(record => record.status === 'UPLOADED').length;
    const failed = finalRecords.filter(record => record.status === 'FAILED').length;
    if (status) status.textContent = failed
      ? `${uploaded} lampiran tersimpan di Drive · ${failed} gagal. Tekan SIMPAN untuk mencoba ulang.`
      : uploaded
        ? `${uploaded} lampiran sudah tersimpan di Drive. Siap difinalisasi saat SIMPAN ditekan.`
        : 'Belum ada lampiran yang perlu diunggah.';
    scheduleLogisticAttachmentPreviewRender();
    return { uploaded, failed, pending: 0, sessionId };
  }

  // New file selections join the same live queue. Do not wait for the previous
  // worker group to finish as v3.3.1 did; active/idle workers consume them.
  if (!logisticAttachmentUploadRunnerPromise) {
    const runner = runLogisticAttachmentWorkers(status);
    logisticAttachmentUploadRunnerPromise = runner;
  }
  const activeRunner = logisticAttachmentUploadRunnerPromise;
  try {
    await activeRunner;
  } finally {
    if (logisticAttachmentUploadRunnerPromise === activeRunner) logisticAttachmentUploadRunnerPromise = null;
  }

  // Close the narrow race where a new photo was persisted as the worker pool
  // was exiting. Requeue and restart without requiring another Save tap.
  const leftovers = (await getLogisticAttachmentFiles(draft.draftId).catch(() => []))
    .filter(record => ['LOCAL', 'PENDING', 'UPLOADING'].includes(record.status) && record.blob?.size);
  leftovers.forEach(record => {
    if (record.status !== 'PENDING') record.status = 'PENDING';
    enqueueLogisticAttachmentRecord(record, sessionId, token);
  });
  if (leftovers.length && !logisticAttachmentUploadRunnerPromise) {
    return startLogisticAttachmentUploadPipeline(false);
  }

  const finalRecords = await getLogisticAttachmentFiles(draft.draftId);
  const uploaded = finalRecords.filter(record => record.status === 'UPLOADED').length;
  const failed = finalRecords.filter(record => record.status === 'FAILED').length;
  const pending = finalRecords.filter(record => ['LOCAL', 'PENDING', 'UPLOADING'].includes(record.status)).length;
  if (status) status.textContent = failed
    ? `${uploaded} lampiran tersimpan di Drive · ${failed} gagal. Tekan SIMPAN untuk mencoba ulang.`
    : pending
      ? `${uploaded} tersimpan · ${pending} masih menunggu upload.`
      : uploaded
        ? `${uploaded} lampiran sudah tersimpan di Drive. Siap difinalisasi saat SIMPAN ditekan.`
        : 'Belum ada lampiran yang perlu diunggah.';
  scheduleLogisticAttachmentPreviewRender();
  return { uploaded, failed, pending, sessionId };
}

async function clearLogisticAttachmentDraftData(draftId) {
  const files = await getLogisticAttachmentFiles(draftId);
  await Promise.all(files.map(file => deleteLogisticAttachmentFile(file.attachmentId)));
  await deleteLogisticAttachmentDraft(draftId);
  currentAttachmentDraft = null;
}

async function submitLogisticAttachmentTransaction(menuId) {
  if (submitting) return;
  const doNumber = String(document.getElementById('doNumber')?.value || '').trim();
  const remarks = String(document.getElementById('remarks')?.value || '').trim();
  const status = document.getElementById('saveStatus');
  const button = document.getElementById('saveButton');
  if (!doNumber) { showToast('DO Number wajib diisi!', 'error'); return; }
  if (!auth.currentUser) { showToast('Sesi login tidak ditemukan.', 'error'); return; }
  if (remarks.length > 1000) { showToast('Remarks maksimal 1000 karakter.', 'error'); return; }

  submitting = true;
  const startedAt = performance.now();
  const oldButtonText = button?.textContent || '';
  if (button) { button.disabled = true; button.classList.add('sany-is-loading'); button.textContent = 'MEMERIKSA UPLOAD...'; }
  setLogisticAttachmentFormLocked(true);
  let draft = null;
  try {
    // Match QC's pending-photo-add guard: don't finalize before every file
    // selected from the PDA picker has been committed to IndexedDB.
    await waitForPendingLogisticAttachmentAdds_();
    if (!selectedAttachments.length) throw new Error('Minimal satu lampiran wajib disertakan!');
    if (menuId === 'do-balik-dokumentasi' && !selectedAttachments.some(item => item.file.type.startsWith('image/'))) {
      throw new Error('Dokumentasi DO Balik wajib menyertakan minimal satu foto.');
    }
    if (selectedAttachments.length > MAX_ATTACHMENTS) throw new Error('Maksimal 10 lampiran.');

    draft = await ensureLogisticAttachmentDraft(menuId, doNumber);
    draft.doNumber = doNumber; draft.remarks = remarks; draft.inputMethod = inputMethod;
    draft.updatedAt = new Date().toISOString();
    await putLogisticAttachmentDraft(draft);

    const token = await auth.currentUser.getIdToken();
    if (!draft.serverSessionId) {
      const sessionResult = await getLogisticAttachmentSessionContext(draft, token);
      if (sessionResult.finalized) {
        await clearLogisticAttachmentDraftData(draft.draftId);
        await resetScanForm(menuId);
        showToast('Transaksi sebelumnya sudah tersimpan.', 'success');
        return;
      }
    }

    // Only wait/retry when at least one attachment is not yet confirmed.
    // An all-UPLOADED draft skips the pipeline and goes straight to finalization.
    let records = await getLogisticAttachmentFiles(draft.draftId);
    const hasIncomplete = records.some(record => record.status !== 'UPLOADED' || !record.fileId);
    if (hasIncomplete) {
      if (button) button.textContent = 'MENYELESAIKAN UPLOAD...';
      if (status) status.textContent = 'Memastikan semua lampiran tersimpan di Google Drive...';
      await startLogisticAttachmentUploadPipeline(true);
      records = await getLogisticAttachmentFiles(draft.draftId);
    }

    records.sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
    if (!records.length) throw new Error('Minimal satu lampiran wajib diunggah.');
    if (menuId === 'do-balik-dokumentasi' && !records.some(record => String(record.originalMimeType || record.mimeType || '').startsWith('image/'))) {
      throw new Error('Dokumentasi DO Balik wajib menyertakan minimal satu foto.');
    }
    const incomplete = records.filter(record => record.status !== 'UPLOADED' || !record.fileId);
    if (incomplete.length) throw new Error(incomplete.length + ' lampiran belum terkonfirmasi tersimpan. Periksa koneksi dan coba SIMPAN lagi.');

    if (button) button.textContent = 'MEMFINALISASI TRANSAKSI...';
    if (status) status.textContent = `${records.length} lampiran sudah tersimpan. Sedang menyimpan transaksi ke Spreadsheet...`;
    const finalResponse = await callAppsScript({
      action: 'FINALIZE_LOGISTIC_ATTACHMENT_SESSION', idToken: token,
      sessionId: draft.serverSessionId, remarks: remarks, inputMethod: inputMethod
    });
    if (!finalResponse.success || finalResponse.status !== 'FINALIZED') {
      const reconcile = await callAppsScript({ action: 'GET_LOGISTIC_ATTACHMENT_SESSION_STATUS', idToken: token, sessionId: draft.serverSessionId }).catch(() => null);
      if (!reconcile?.success || reconcile.session?.status !== 'FINALIZED') {
        throw new Error(finalResponse.message || 'Finalisasi belum dikonfirmasi server. Lampiran yang sudah berhasil tetap tersimpan untuk dilanjutkan.');
      }
    }

    console.info('[SANY Logistic] Background QC-style upload finalized', {
      menu: menuId, doNumber, sessionId: draft.serverSessionId, attachmentCount: records.length,
      elapsedMs: Math.round(performance.now() - startedAt), uploadWorkers: LOGISTIC_ATTACHMENT_WORKERS
    });
    await clearLogisticAttachmentDraftData(draft.draftId);
    await resetScanForm(menuId);
    showToast(finalResponse.message || 'Transaksi berhasil disimpan.', 'success');
  } catch (error) {
    console.error('[SANY Logistic] Attachment transaction failed:', error);
    if (draft) { draft.status = 'OPEN'; draft.updatedAt = new Date().toISOString(); await putLogisticAttachmentDraft(draft).catch(() => {}); }
    if (status) status.textContent = error.message || 'Penyimpanan gagal.';
    showToast('Gagal menyimpan: ' + (error.message || error), 'error');
    if (button) {
      button.disabled = false; button.classList.remove('sany-is-loading');
      button.textContent = oldButtonText || (menuId === 'do-balik-dokumentasi' ? 'SIMPAN DOKUMENTASI DO BALIK' : 'SIMPAN TRANSAKSI');
    }
    setLogisticAttachmentFormLocked(false);
  } finally {
    submitting = false;
  }
}

// ==================================================
// 50. PILIH FOTO / PDF
// ==================================================

async function waitForPendingLogisticAttachmentAdds_() {
  // A PDA file picker may still be persisting one or more selected Blobs.
  while (logisticPendingAttachmentAddTasks.size) {
    await Promise.allSettled(Array.from(logisticPendingAttachmentAddTasks));
  }
}

async function handleAttachments(event) {
  const files = Array.from(event.target.files || []);
  event.target.value = '';
  if (!files.length) return;

  // Serialize only the short local-registration phase. Drive upload remains
  // parallel, and this prevents two rapid camera events sharing one sequence.
  const addTask = logisticAttachmentAddChain.then(async () => {
    let added = 0;
    for (const file of files) {
      try {
        await saveLogisticAttachmentSelection(file);
        added++;
        scheduleLogisticAttachmentPreviewRender();
      } catch (error) {
        showToast(error.message || 'Lampiran gagal disimpan sementara.', 'error');
      }
    }
    if (added) {
      const status = document.getElementById('saveStatus');
      if (status) status.textContent = `${added} lampiran tersimpan lokal. Upload otomatis ke Google Drive sedang dimulai...`;
      startLogisticAttachmentUploadPipeline(false).catch(error => {
        console.error('[SANY Logistic] Automatic upload start failed:', error);
        const target = document.getElementById('saveStatus');
        if (target) target.textContent = 'Upload otomatis belum dapat dimulai: ' + (error.message || error);
      });
    }
  });
  logisticAttachmentAddChain = addTask.catch(() => {});
  logisticPendingAttachmentAddTasks.add(addTask);
  try { await addTask; }
  finally { logisticPendingAttachmentAddTasks.delete(addTask); }
}

let logisticAttachmentPreviewPending = false;
function scheduleLogisticAttachmentPreviewRender() {
  if (logisticAttachmentPreviewPending) return;
  logisticAttachmentPreviewPending = true;
  window.requestAnimationFrame(() => {
    logisticAttachmentPreviewPending = false;
    renderAttachmentPreviews();
  });
}


// ==================================================
// 51. PREVIEW FOTO DAN PDF
// ==================================================

function renderAttachmentPreviews() {
  const container = document.getElementById("attachmentPreviewList");
  const status = document.getElementById("attachmentStatus");
  if (!container || !status) return;

  container.innerHTML = "";
  selectedAttachments.forEach((item, index) => {
    const card = document.createElement("div");
    card.style.cssText = "border:1px solid #ddd;border-radius:8px;padding:7px;min-width:0;";

    if (item.file.type.startsWith("image/")) {
      const img = document.createElement("img");
      img.src = item.previewUrl;
      img.style.cssText = "width:100%;height:120px;object-fit:cover;border-radius:5px;";
      card.appendChild(img);
    } else {
      const pdf = document.createElement("div");
      pdf.style.cssText = "height:120px;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#fff1f1;border-radius:5px;color:#C62828;font-weight:bold;";
      pdf.innerHTML = '<div style="font-size:35px">PDF</div><div style="font-size:12px">Dokumen PDF</div>';
      card.appendChild(pdf);
    }

    const filename = document.createElement("div");
    filename.textContent = item.file.name;
    filename.style.cssText = "font-size:11px;overflow-wrap:anywhere;margin:5px 0;";
    const size = document.createElement("div");
    size.textContent = (item.file.size / 1024 / 1024).toFixed(2) + " MB";
    size.style.fontSize = "11px";
    const progress = document.createElement("div");
    progress.textContent = ({
      LOCAL: "TERSIMPAN DI PERANGKAT", PENDING: "MENUNGGU UPLOAD",
      UPLOADING: "SEDANG DIUNGGAH", UPLOADED: "TERSIMPAN DI DRIVE",
      FAILED: "UPLOAD GAGAL", NEEDS_RESELECT: "PILIH ULANG FILE"
    })[item.status || "LOCAL"] || "TERSIMPAN DI PERANGKAT";
    progress.style.cssText = "font-size:10px;font-weight:700;margin-top:5px;color:" +
      (item.status === "UPLOADED" ? "#188038" : item.status === "FAILED" ? "#c62828" : "#555");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "HAPUS";
    remove.style.cssText = "width:100%;margin-top:7px;padding:7px;";
    remove.disabled = Boolean(submitting || item.status === 'UPLOADING' || logisticDynamicInFlightIds.has(item.attachmentId));
    remove.title = remove.disabled ? 'Lampiran sedang diunggah. Tunggu proses selesai.' : 'Hapus lampiran';
    remove.onclick = () => removeAttachment(index);
    card.append(filename, size, progress);
    if (item.error) {
      const error = document.createElement("div");
      error.textContent = item.error;
      error.style.cssText = "font-size:10px;color:#c62828;margin-top:4px;overflow-wrap:anywhere;";
      card.appendChild(error);
    }
    card.appendChild(remove);
    container.appendChild(card);
  });

  const totalSize = selectedAttachments.reduce((sum, item) => sum + Number(item.file?.size || 0), 0);
  const uploaded = selectedAttachments.filter(item => item.status === "UPLOADED").length;
  status.textContent = `Lampiran: ${selectedAttachments.length}/10 | ${uploaded} tersimpan | Total: ${(totalSize / 1024 / 1024).toFixed(2)} MB`;
}


// ==================================================
// 52. HAPUS LAMPIRAN
// ==================================================

async function removeAttachment(index) {
  const item = selectedAttachments[index];
  if (!item) return;
  if (submitting || item.status === 'UPLOADING' || logisticDynamicInFlightIds.has(item.attachmentId)) {
    showToast('Lampiran sedang diunggah. Tunggu sampai proses selesai sebelum menghapus.', 'error');
    return;
  }

  const draft = currentAttachmentDraft;
  const attachmentId = String(item.attachmentId || '');
  // Stop a queued-but-not-started item before requesting server cancellation.
  if (attachmentId) {
    for (let i = logisticDynamicUploadQueue.length - 1; i >= 0; i--) {
      if (logisticDynamicUploadQueue[i]?.record?.attachmentId === attachmentId) {
        logisticDynamicUploadQueue.splice(i, 1);
      }
    }
    logisticDynamicQueuedIds.delete(attachmentId);
    signalLogisticAttachmentQueueChange();
  }

  try {
    if (draft?.serverSessionId && attachmentId) {
      const token = await auth.currentUser.getIdToken();
      let response = null;
      let cancelError = null;
      try {
        response = await callAppsScript({
          action: 'CANCEL_LOGISTIC_ATTACHMENT',
          idToken: token,
          sessionId: draft.serverSessionId,
          attachmentId: attachmentId
        });
      } catch (error) {
        cancelError = error;
      }
      if (!response?.success || response.cancelled !== true) {
        // A network timeout can happen after the server has committed cancellation.
        // Reconcile by Attachment ID before deciding whether to keep the local file.
        const statusResponse = await callAppsScript({
          action: 'GET_LOGISTIC_ATTACHMENT_SESSION_STATUS',
          idToken: token,
          sessionId: draft.serverSessionId
        }).catch(() => null);
        const remote = (statusResponse?.attachments || []).find(row => row.attachmentId === attachmentId);
        if (remote?.status !== 'CANCELLED') {
          throw new Error(response?.message || cancelError?.message || 'Lampiran belum berhasil dibatalkan di server.');
        }
      }
    }
  } catch (error) {
    showToast('Lampiran belum dapat dihapus: ' + (error.message || error), 'error');
    // If cancellation did not happen, resume a queued upload rather than leave it stranded.
    if (draft && item.status !== 'UPLOADED') {
      startLogisticAttachmentUploadPipeline(false).catch(retryError => {
        console.warn('[SANY Logistic] Upload restart after cancellation error:', retryError);
      });
    }
    return;
  }

  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  selectedAttachments.splice(index, 1);
  if (attachmentId) await deleteLogisticAttachmentFile(attachmentId).catch(() => {});
  if (draft) {
    draft.updatedAt = new Date().toISOString();
    await putLogisticAttachmentDraft(draft);
  }
  renderAttachmentPreviews();
  showToast('Lampiran berhasil dihapus.', 'success');
}


// ==================================================
// 53. KOMPRES FOTO
// ==================================================

async function compressPhoto(file) {

  let bitmap;

  try {

    bitmap = await createImageBitmap(file);

  } catch (error) {

    throw new Error(
      "Gagal membaca foto: " + file.name
    );
  }

  const maxDimension = 1600;

  const scale = Math.min(
    1,
    maxDimension / Math.max(bitmap.width, bitmap.height)
  );

  const canvas = document.createElement("canvas");

  canvas.width = Math.round(bitmap.width * scale);

  canvas.height = Math.round(bitmap.height * scale);

  const ctx = canvas.getContext("2d");

  ctx.drawImage(
    bitmap,
    0,
    0,
    canvas.width,
    canvas.height
  );

  bitmap.close();

  const blob = await new Promise(resolve => {

    canvas.toBlob(
      resolve,
      "image/jpeg",
      0.72
    );
  });

  if (!blob) {
    throw new Error("Gagal mengompres foto.");
  }

  if (blob.size > MAX_FILE_SIZE) {

    throw new Error(
      "Foto " + file.name + " masih melebihi 5 MB."
    );
  }

  return blob;
}


// ==================================================
// 54. BACA FILE BASE64
// ==================================================

function readFileBase64(file) {

  return new Promise((resolve, reject) => {

    const reader = new FileReader();

    reader.onload = () => {

      resolve(
        String(reader.result).split(",")[1]
      );
    };

    reader.onerror = () => {

      reject(
        new Error(
          "Gagal membaca file: " + file.name
        )
      );
    };

    reader.readAsDataURL(file);
  });
}


// ==================================================
// 55. QR SCANNER
// ==================================================

async function startScanner() {

  if (!["scan", "batch"].includes(currentStep)) return;

  if (cameraStarting || scanner) return;

  if (typeof Html5Qrcode === "undefined") {

    showToast(
      "Library QR Scanner belum dimuat.",
      "error"
    );

    return;
  }

  const reader = document.getElementById("reader");

  if (!reader) return;

  cameraStarting = true;

  try {

    scanner = new Html5Qrcode("reader");

    await scanner.start(
      { facingMode: "environment" },
      {
        fps: 10,
        qrbox: {
          width: 250,
          height: 250
        }
      },
      decodedText => {

        handleDOScanned(decodedText);
      },
      () => {}
    );

    try {

      const settings = scanner.getRunningTrackSettings();

      if (settings && settings.deviceId) {

        qrCameraId = settings.deviceId;

        console.log(
          "QR camera ID:",
          qrCameraId
        );
      }

    } catch (cameraInfoError) {

      console.warn(
        "Tidak bisa membaca ID kamera QR:",
        cameraInfoError
      );
    }

  } catch (error) {

    scanner = null;

    console.warn("Scanner kamera:", error);

    showToast(
      "Kamera tidak tersedia. Gunakan scanner PDA atau INPUT MANUAL.",
      "error"
    );

  } finally {

    cameraStarting = false;
  }
}


// ==================================================
// 56. TUTUP SCANNER
// ==================================================

async function stopScanner() {

  if (!scanner) return;

  const currentScanner = scanner;

  scanner = null;

  try {

    await currentScanner.stop();

    await currentScanner.clear();

  } catch (error) {

    console.warn("Scanner:", error);
  }
}


// ==================================================
// 57. KEMBALI DASHBOARD
// ==================================================

async function goHome() {

  await stopScanner();

  clearSelectedAttachments();

  currentMenu = null;
  currentStep = "scan";
  qrCameraId = null;
  activeBatch = null;

  const user = auth.currentUser;

  if (user) {

    await verifyAccess(user);

  } else {

    showLogin();
  }
}


// ==================================================
// 58. RESET FORM SELF PICKUP
// ==================================================

// Implementasi final resetScanForm berada di Bagian 6.


// ==================================================
// AKHIR BAGIAN 5 DARI 6
// BAGIAN 6 DARI 6
// FINALISASI DAN TRANSAKSI SELF PICKUP
// ==================================================


// ==================================================
// 59. TAMPILAN SCAN TRANSAKSI LAMA
// ==================================================

function renderScanScreen() {

  const menu = menus.find(
    item => item.id === currentMenu
  );

  if (!menu) return;

  currentStep = "scan";

  main.innerHTML = `
    <section
      class="form-scan"
      style="max-width:550px;margin:auto;padding:15px"
    >

      <button
        type="button"
        onclick="goHome()"
      >
        ← Kembali
      </button>

      <h2>${escapeHTML(menu.title)}</h2>

      <div
        style="
          background:#e8f5e9;
          padding:10px;
          border-radius:8px;
          margin:12px 0;
          color:#216b32;
          font-weight:bold;
        "
      >
        SCAN MODE AKTIF
      </div>

<div style="text-align:center;margin:15px 0">
  <button
    type="button"
    id="batchCameraButton"
    style="padding:12px;width:100%;max-width:350px"
  >
    AKTIFKAN KAMERA HP
  </button>

  <div
    id="reader"
    style="
      width:100%;
      max-width:350px;
      margin:15px auto;
      min-height:0;
    "
  ></div>
</div>
      <p style="text-align:center">
        Arahkan kamera ke QR Code DO atau gunakan
        tombol scanner PDA.
      </p>

      <label for="doNumber">DO Number</label>

      <input
        type="text"
        id="doNumber"
        placeholder="Scan barcode atau input DO Number"
        autocomplete="off"
        style="
          width:100%;
          box-sizing:border-box;
          padding:12px;
        "
      >

      <button
        type="button"
        id="manualButton"
        onclick="switchToManual()"
        style="width:100%;margin-top:12px"
      >
        INPUT MANUAL
      </button>

      ${currentMenu === "trucking" ? `
        <div style="margin-top:15px">
          <label>Logistic Name (Opsional)</label>

          <input
            type="text"
            id="logisticName"
            placeholder="Nama logistik"
            style="width:100%;box-sizing:border-box;padding:12px"
          >
        </div>
      ` : ""}

      ${!["selfpickup", "do-balik-dokumentasi"].includes(currentMenu) ? `
        <div style="margin-top:15px">

          <label>Remarks</label>

          <textarea
            id="remarks"
            placeholder="Keterangan (opsional)"
            style="width:100%;box-sizing:border-box"
          ></textarea>

          <button
            id="saveButton"
            type="button"
            onclick="submitScan('${currentMenu}')"
            style="width:100%;margin-top:15px"
          >
            SIMPAN
          </button>

          <p id="saveStatus"></p>

        </div>
      ` : ""}

      <p id="inputMethod">
        Metode input: MENUNGGU SCAN / MANUAL
      </p>

    </section>
  `;

  const cameraButton = document.getElementById("batchCameraButton");

  if (cameraButton) {
    cameraButton.addEventListener("click", async () => {
      await startScanner();
    });
  }

  const doInput = document.getElementById("doNumber");

  // Keyboard wedge:
  // Scanner PDA mengirim barcode sebagai teks
  // dan biasanya diakhiri tombol Enter.
  doInput.addEventListener("keydown", event => {

    if (event.key !== "Enter") return;

    event.preventDefault();

    if (currentStep !== "scan") return;

    const value = doInput.value.trim();

    if (!value) return;

    inputMethod = "SCAN";

    handleDOScanned(value);
  });

  if (currentMenu === "trucking") {

    document.getElementById("logisticName").addEventListener(
      "focus",
      () => stopScanner()
    );
  }
}



// ==================================================
// 61. RESET FORM SETELAH SELF PICKUP
// ==================================================

async function resetScanForm(id) {

  await stopScanner();

  clearSelectedAttachments();

  currentStep = "scan";

  inputMethod = "MANUAL";

  qrCameraId = null;

  renderScanScreen();

  const input = document.getElementById("doNumber");

  if (input) input.focus();
}


// ==================================================
// 62. SIMPAN TRANSAKSI SELF PICKUP
// ==================================================

async function submitScan(id) {
  if (submitting) return;
  if (BATCH_MENUS.includes(id)) {
    showToast("Menu ini menggunakan Batch Processing.", "error");
    return;
  }
  if (!["selfpickup", "do-balik-dokumentasi"].includes(id)) {
    showToast("Menu transaksi ini tidak tersedia dalam alur transaksi satuan.", "error");
    return;
  }
  await submitLogisticAttachmentTransaction(id);
}


// ==================================================
// 63. PEMULIHAN BATCH SAAT HALAMAN DIMUAT
// ==================================================

async function initializeBatchStorage() {

  try {

    await openBatchDatabase();

    console.log(
      "SANY BATCH STORAGE READY"
    );

    if (navigator.storage &&
        navigator.storage.persist) {

      try {

        const persistent =
          await navigator.storage.persist();

        console.log(
          "IndexedDB persistent storage:",
          persistent
        );

      } catch (error) {

        console.warn(
          "Persistent storage tidak tersedia:",
          error
        );
      }
    }

    return true;

  } catch (error) {

    console.error(
      "Batch storage initialization:",
      error
    );

    showToast(
      "Database lokal tidak tersedia: " + error.message,
      "error"
    );

    return false;
  }
}


// ==================================================
// 64. PENUTUP DAN INFORMASI VERSI
// ==================================================

console.log(
  "SANY LOGISTIC SYSTEM FRONTEND v3.3.1 LOADED"
);

console.log(
  "BATCH MENUS:",
  BATCH_MENUS
);

console.log(
  "SINGLE TRANSACTION MENUS:",
  ["selfpickup", "do-balik-dokumentasi"]
);

initializeBatchStorage();


// ==================================================
// AKHIR BAGIAN 6 DARI 6
