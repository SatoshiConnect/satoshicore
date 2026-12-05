const DB_NAME = 'satoshicore-chart-data';
const DB_VERSION = 1;
const STORE_NAME = 'datasets';

function openDatabase() {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('This browser cannot store chart files locally.'));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'symbol' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open local chart storage.'));
    request.onblocked = () => reject(new Error('Close other SatoshiCore tabs to update chart storage.'));
  });
}

async function transact(mode, action) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, mode);
    const request = action(transaction.objectStore(STORE_NAME));
    let result;
    request.onsuccess = () => { result = request.result; };
    request.onerror = () => reject(request.error || new Error('Could not access saved chart data.'));
    transaction.oncomplete = () => {
      database.close();
      resolve(result);
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error || new Error('Could not save chart data locally.'));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error || new Error('Local chart storage was interrupted.'));
    };
  });
}

export function loadChartDataset(symbol) {
  return transact('readonly', (store) => store.get(symbol));
}

export function saveChartDataset(dataset) {
  return transact('readwrite', (store) => store.put(dataset));
}

export function deleteChartDataset(symbol) {
  return transact('readwrite', (store) => store.delete(symbol));
}
