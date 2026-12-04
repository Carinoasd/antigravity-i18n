/**
 * 所有測試共用的保護：測試絕不可連網。
 * 需要網路的功能（例如 update-locales）一律注入假的 fetch；忘記注入時這裡會直接報錯，
 * 而不是悄悄連到 GitHub。
 */
globalThis.fetch = (() => Promise.reject(new Error('測試不可連網：請注入假的 fetch'))) as typeof fetch;
