# واژه‌نامه دامنه TLD

اصطلاحات محصول در سه زبان (فارسی، ترکی، انگلیسی) و معادل فنی آن‌ها در کد.

| فارسی | ترکی | English | معادل فنی |
| --- | --- | --- | --- |
| بار | Yük | Cargo / Load | `cargo` |
| صاحب بار | Yük sahibi | Cargo owner | `shipper` |
| راننده | Sürücü | Driver | `driver` |
| کشنده | Çekici | Tractor unit | `tractor` |
| کامیون | Kamyon | Truck | `truck` |
| تریلر | Römork | Trailer | `trailer` |
| نیمه‌یدک | Yarı römork | Semi-trailer | `semi_trailer` |
| پلاک | Plaka | License plate | `plate` |
| پلاک عمومی | Genel plaka | Public plate | `plate_type: public` |
| ناوگان | Filo | Fleet | `fleet` |
| پیشنهاد | Teklif | Offer / Bid | `offer` |
| سفر | Sefer | Trip | `trip` |
| بارنامه | İrsaliye / Konşimento | Waybill | `waybill` |
| باسکول | Kantar | Weighbridge | `weighbridge` |
| وزن خالص | Net ağırlık | Net weight | `net_weight_kg` |
| امانت وجه | Emanet | Escrow | `escrow` |
| کارمزد | Komisyon | Platform fee | `platform_fee` |
| مالیات | Vergi | Tax | `tax` |
| دفترکل | Defter | Ledger | `ledger` |
| اختلاف | Anlaşmazlık | Dispute | `dispute` |
| داوری | Tahkim | Arbitration | `arbitration` |
| اعلان | Bildirim | Notification | `notification` |
| صندوق خروجی | Giden kutusu | Outbox | `outbox` |
| ریال | Riyal | Rial | `amount_rial` (BigInt، در JSON رشته) |

## قواعد واژگان کد

- نام جدول‌ها، ستون‌ها و فیلدهای قرارداد **انگلیسی و snake_case** هستند؛ متن نمایشی از کاتالوگ پیام می‌آید.
- «بار» در کد همیشه `cargo` است، نه `load` یا `shipment`.
- «سفر» در کد `trip` است، نه `journey` یا `ride`.
- مبلغ همیشه با پسوند واحد آمده است: `amount_rial`، `fee_bps`، `tax_bps`.
- basis point با `bps` نمایش داده می‌شود: ۱۰۰۰۰ bps = ۱۰۰٪، ۵۰۰ bps = ۵٪.
