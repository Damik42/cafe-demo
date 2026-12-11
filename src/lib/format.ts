// src/lib/format.ts — общие форматтеры.

/** 2400 → "2 400 ₸" (неразрывный пробел, чтобы цена не переносилась) */
export function formatPrice(value: number): string {
  return new Intl.NumberFormat('ru-RU').format(value).replace(/\s/g, ' ') + ' ₸';
}

/** "+7 700 000 00 00" → "+77000000000" для ссылки tel: */
export function telHref(phone: string): string {
  return 'tel:' + phone.replace(/[^\d+]/g, '');
}

/** Номер WhatsApp только цифрами + готовый текст сообщения */
export function waHref(number: string, text = 'Здравствуйте! Хочу забронировать столик.'): string {
  return `https://wa.me/${number.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
}
