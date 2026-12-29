import {createTestI18n} from '@mndw/sdk/testing';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';

export {enCatalog, ruCatalog};

export const en = createTestI18n(enCatalog, 'en');
export const ru = createTestI18n(ruCatalog, 'ru');
