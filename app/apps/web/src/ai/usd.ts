import { formatNumber } from '../i18n/format';

/** An amount of US dollars in the language in use ("$5", "$0.40", "5,00 USD"): the number of decimals is the caller's, the currency's sign the language's. */
export const usd = (dollars: number, min = 2, max = min) => formatNumber(dollars, { style: 'currency', currency: 'USD', minimumFractionDigits: min, maximumFractionDigits: max });
