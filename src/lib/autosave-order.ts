// Posted with each autosave: the form's id on this page load and the save's
// number, which grows with every save the page makes, and `.press` after it
// for a press (Test connection). The server keeps a form's saves in that
// order (see #lib/server/autosave-order).
export const SAVE_ORDER_FIELD = 'autosave-order';
