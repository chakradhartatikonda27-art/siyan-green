'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const hashPin = pin => crypto.createHash('sha256').update('greenos:' + String(pin)).digest('hex');

const SUB = {
  rose: 'Roses', hibiscus: 'Hibiscus', jasmine: 'Jasmine', marigold: 'Marigold',
  bougain: 'Bougainvillea', orchid: 'Orchids', mango: 'Mango', guava: 'Guava',
  lemon: 'Citrus', banana: 'Banana', monstera: 'Foliage', fern: 'Foliage',
  pothos: 'Climbers', snake: 'Air purifying', lily: 'Flowering indoor',
  areca: 'Indoor palms', coconut: 'Coconut', royal: 'Palm trees', neem: 'Avenue trees',
  raintree: 'Shade trees', croton: 'Colour leaves', bamboo: 'Bamboo',
  jade: 'Succulents', barrel: 'Cactus', tulsi: 'Tulsi', aloe: 'Aloe',
  bonsai: 'Ficus', lotus: 'Lotus'
};

const RAW_PLANTS = [
  ['Areca Palm','Dypsis lutescens','అరేకా పామ్','Palms','areca','',450,2400,300,400,'Partial','Medium','60 cm','8 in','B'],
  ['Royal Palm','Roystonea regia','రాయల్ పామ్','Large trees','royal','',18500,86,24,20,'Full sun','Medium','4.2 m','Field','S'],
  ['Monstera Deliciosa','Monstera deliciosa','మాన్‌స్టెరా','Indoor','monstera','',850,640,40,150,'Shade','Medium','45 cm','10 in','B'],
  ['Snake Plant','Dracaena trifasciata','స్నేక్ ప్లాంట్','Indoor','snake','',220,1850,0,300,'Shade','Low','35 cm','6 in','B'],
  ['Hibiscus','Hibiscus rosa-sinensis','మందార','Flowering','hibiscus','#d9364f',120,3200,200,500,'Full sun','High','50 cm','8 in','B'],
  ['Jasmine','Jasminum sambac','మల్లె','Flowering','jasmine','',90,4100,350,600,'Full sun','Medium','40 cm','6 in','B'],
  ['Pink Rose','Rosa × hybrida','గులాబీ','Flowering','rose','#e86a92',150,180,60,400,'Full sun','Medium','35 cm','8 in','B'],
  ['Marigold','Tagetes erecta','బంతి','Flowering','marigold','#f08a1c',25,10950,1200,2000,'Full sun','Medium','20 cm','4 in','B'],
  ['Mango Banganapalli','Mangifera indica','మామిడి','Fruit','mango','',350,1190,250,300,'Full sun','Medium','75 cm','10 in','B'],
  ['Guava','Psidium guajava','జామ','Fruit','guava','',180,655,0,200,'Full sun','Medium','60 cm','8 in','B'],
  ['Neem','Azadirachta indica','వేప','Large trees','neem','',140,2600,800,500,'Full sun','Low','1.2 m','12 in','B'],
  ['Rain Tree','Samanea saman','నిద్ర గన్నేరు','Large trees','raintree','',42000,31,6,10,'Full sun','Medium','3.1 m','Field','S'],
  ['Ficus Bonsai','Ficus microcarpa','ఫైకస్ బోన్సాయ్','Bonsai','bonsai','',2400,48,3,15,'Partial','Medium','45 cm','Ceramic','S'],
  ['Jade Plant','Crassula ovata','జేడ్ ప్లాంట్','Succulents','jade','',160,920,0,200,'Partial','Low','18 cm','4 in','B'],
  ['Golden Barrel Cactus','Echinocactus grusonii','గోల్డెన్ బారెల్','Succulents','barrel','',380,74,0,100,'Full sun','Low','15 cm','6 in','B'],
  ['Tulsi','Ocimum tenuiflorum','తులసి','Medicinal','tulsi','',40,5200,0,800,'Full sun','Medium','25 cm','5 in','B'],
  ['Bougainvillea','Bougainvillea glabra','కాగితం పూలు','Flowering','bougain','#c2338f',130,3400,400,500,'Full sun','Low','60 cm','8 in','B'],
  ['Peace Lily','Spathiphyllum wallisii','పీస్ లిల్లీ','Indoor','lily','',320,410,20,120,'Shade','High','40 cm','8 in','B'],
  ['Coconut Palm','Cocos nucifera','కొబ్బరి','Palms','coconut','',650,1400,120,200,'Full sun','Medium','1.5 m','14 in','B'],
  ['Croton','Codiaeum variegatum','క్రోటన్','Ornamental','croton','',110,2800,0,400,'Partial','Medium','40 cm','6 in','B'],
  ['Lotus','Nelumbo nucifera','తామర','Aquatic','lotus','',480,160,10,40,'Full sun','High','30 cm','Bowl','B'],
  ['Aloe Vera','Aloe barbadensis','కలబంద','Medicinal','aloe','',80,3100,0,400,'Full sun','Low','30 cm','6 in','B'],
  ['Money Plant','Epipremnum aureum','మనీ ప్లాంట్','Indoor','pothos','',180,2200,150,300,'Shade','Medium','60 cm','8 in','B'],
  ['Boston Fern','Nephrolepis exaltata','ఫెర్న్','Indoor','fern','',240,780,0,150,'Shade','High','35 cm','8 in','B'],
  ['Orchid','Phalaenopsis hybrid','ఆర్కిడ్','Flowering','orchid','#b65fc9',950,210,12,60,'Partial','Low','45 cm','5 in','B'],
  ['Lemon','Citrus limon','నిమ్మ','Fruit','lemon','',220,890,60,200,'Full sun','Medium','70 cm','10 in','B'],
  ['Banana','Musa acuminata','అరటి','Fruit','banana','',60,4200,500,600,'Full sun','High','80 cm','8 in','B'],
  ['Golden Bamboo','Bambusa vulgaris','వెదురు','Ornamental','bamboo','',320,540,40,100,'Full sun','Medium','1.8 m','12 in','B'],
  ['Red Rose','Rosa × hybrida','ఎర్ర గులాబీ','Flowering','rose','#c9243f',160,620,40,300,'Full sun','Medium','35 cm','8 in','B'],
  ['Yellow Rose','Rosa × hybrida','పసుపు గులాబీ','Flowering','rose','#f2c230',170,410,0,200,'Full sun','Medium','35 cm','8 in','B'],
  ['White Rose','Rosa × hybrida','తెల్ల గులాబీ','Flowering','rose','#f7f2e6',170,260,0,150,'Full sun','Medium','35 cm','8 in','B'],
  ['Yellow Hibiscus','Hibiscus rosa-sinensis','పసుపు మందార','Flowering','hibiscus','#f2c230',140,900,0,200,'Full sun','High','50 cm','8 in','B'],
  ['Pink Hibiscus','Hibiscus rosa-sinensis','గులాబీ రంగు మందార','Flowering','hibiscus','#f08ab0',140,760,50,200,'Full sun','High','50 cm','8 in','B'],
  ['Yellow Marigold','Tagetes erecta','పసుపు బంతి','Flowering','marigold','#f5cf2e',25,8400,600,2000,'Full sun','Medium','20 cm','4 in','B'],
  ['White Bougainvillea','Bougainvillea glabra','తెల్ల కాగితం పూలు','Flowering','bougain','#f5efe2',150,700,0,200,'Full sun','Low','60 cm','8 in','B'],
  ['Orange Bougainvillea','Bougainvillea × buttiana','నారింజ కాగితం పూలు','Flowering','bougain','#f08a3c',150,880,80,200,'Full sun','Low','60 cm','8 in','B'],
  ['White Orchid','Phalaenopsis hybrid','తెల్ల ఆర్కిడ్','Flowering','orchid','#f3eef5',980,140,0,60,'Partial','Low','45 cm','5 in','B'],
  ['Jaji Jasmine','Jasminum grandiflorum','జాజి మల్లె','Flowering','jasmine','',110,1900,100,400,'Full sun','Medium','45 cm','6 in','B'],
  ['Mango Totapuri','Mangifera indica','తోతాపురి మామిడి','Fruit','mango','',320,840,0,200,'Full sun','Medium','75 cm','10 in','B'],
  ['Mango Chinna Rasalu','Mangifera indica','చిన్న రసాలు','Fruit','mango','',380,560,60,200,'Full sun','Medium','75 cm','10 in','B'],
  ['Taiwan Pink Guava','Psidium guajava','తైవాన్ పింక్ జామ','Fruit','guava','',220,730,0,200,'Full sun','Medium','60 cm','8 in','B'],
  ['Sweet Orange','Citrus sinensis','బత్తాయి','Fruit','lemon','#f5a02a',260,610,40,150,'Full sun','Medium','70 cm','10 in','B'],
  ['Marigold Seeds','Tagetes erecta','బంతి విత్తనాలు','Seeds','seedpk','#f08a1c',30,640,0,100,'—','—','10 g','Packet','B','Flower seeds'],
  ['Sunflower Seeds','Helianthus annuus','పొద్దుతిరుగుడు విత్తనాలు','Seeds','seedpk','#f2c230',35,520,0,100,'—','—','10 g','Packet','B','Flower seeds'],
  ['Tomato Seeds','Solanum lycopersicum','టమాటా విత్తనాలు','Seeds','seedpk','#d9362b',40,480,0,100,'—','—','5 g','Packet','B','Vegetable seeds'],
  ['Chilli Seeds','Capsicum annuum','మిరప విత్తనాలు','Seeds','seedpk','#3f8f5f',40,450,0,100,'—','—','5 g','Packet','B','Vegetable seeds'],
  ['Terracotta Pot 8 in','Clay pot','మట్టి కుండీ','Pots','potT','',60,4000,300,500,'—','—','8 in','—','B','Pots'],
  ['Ceramic Pot Blue','Glazed ceramic','సిరామిక్ కుండీ','Pots','potC','',380,260,0,60,'—','—','10 in','—','B','Pots'],
  ['Grow Bag 12 in','HDPE grow bag','గ్రో బ్యాగ్','Pots','potG','',45,3200,0,400,'—','—','12 in','—','B','Grow bags'],
  ['Watering Can 5 L','Garden tool','నీళ్ల డబ్బా','Pots','can','',290,180,0,40,'—','—','5 L','—','B','Tools'],
  ['Vermicompost 5 kg','Organic manure','వర్మీకంపోస్ట్','Garden materials','bag','#8a6a4a',120,900,0,150,'—','—','5 kg','—','B','Manure'],
  ['Cocopeat Block 5 kg','Growing media','కోకోపీట్','Garden materials','bag','#b0683f',180,600,0,100,'—','—','5 kg','—','B','Soil mix'],
  ['Potting Mix 10 kg','Growing media','పాటింగ్ మిక్స్','Garden materials','bag','#4d6358',260,420,0,80,'—','—','10 kg','—','B','Soil mix'],
  ['NPK 19:19:19 1 kg','Water-soluble fertilizer','ఎన్‌పీకే ఎరువు','Garden materials','bag','#2b7a8c',210,380,0,80,'—','—','1 kg','—','B','Fertilizer'],
  ['Neem Oil 500 ml','Organic pest control','వేప నూనె','Garden materials','bottle','',240,310,0,60,'—','—','500 ml','—','B','Pest control']
];

const MODULE_ROWS = {
  lifecycle: [
    ['KDM-S-00509','Royal Palm','Mature','4.2 m','6 yr','Field','Ready'],
    ['KDM-S-01479','Rain Tree','Semi-mature','3.1 m','4 yr','Field','Growing'],
    ['KDM-B-00412','Areca Palm · batch of 400','Juvenile','60 cm','8 mo','8 in','Hardening'],
    ['KDM-B-01188','Mango Banganapalli · 250 grafts','Grafted sapling','75 cm','11 mo','10 in','Ready'],
    ['KDM-S-01576','Ficus Bonsai','Specimen','45 cm','12 yr','Ceramic','Ready']
  ],
  production: [
    ['PB-2611','Seed sowing','Marigold','12,000','10,800','10,950','Ready'],
    ['PB-2608','Cutting','Bougainvillea','4,000','3,400','—','Growing'],
    ['PB-2603','Grafting','Mango Banganapalli','1,500','1,275','1,190','Hardening'],
    ['PB-2597','Air layering','Guava','800','640','655','Ready'],
    ['PB-2590','Cutting','Hibiscus','2,500','2,100','1,420','Failed']
  ],
  health: [
    ['HR-884','Hibiscus · KDM-B-00800','Shade house B','Mealybug','Lakshmi K.','—','Under treatment'],
    ['HR-883','Areca Palm · KDM-B-00412','Greenhouse A','Leaf spot','Suresh P.','—','Recovered'],
    ['HR-881','Rose · KDM-B-00994','Open field C','Black spot','Ramana M.','₹4,200','Damaged'],
    ['HR-879','Imported ficus lot','Storage & quarantine','New arrival check','Dr. Anitha','—','Quarantine'],
    ['HR-876','Marigold · PB-2570','Propagation E','Root rot after rain','Lakshmi K.','₹11,500','Dead']
  ],
  orders: [
    ['SO-10482','Green Vista Landscapes','Royal Palm × 24','₹4,44,000','Kadiyam','Partial','Processing'],
    ['SO-10481','Seaview Grand Hotel','Areca Palm × 120','₹54,000','Visakhapatnam','Paid','Dispatched'],
    ['SO-10479','Al Barsha Gardens LLC','Mixed ornamentals × 2,400','₹9,80,000','Kadiyam','Pending','Confirmed'],
    ['SO-10476','Sravani R.','Rose × 12, Jasmine × 6','₹2,340','Hyderabad','Paid','Delivered'],
    ['SO-10470','City Parks Department','Neem × 800','₹1,12,000','Kadiyam + Visakhapatnam','Pending','Pending']
  ],
  reservations: [
    ['RS-0731','Green Vista Landscapes','Royal Palm × 24','18 Dec','₹1,00,000','Reserved'],
    ['RS-0729','City Parks Department','Neem × 800','17 Dec','—','Reserved'],
    ['RS-0725','Meridian School','Mango × 120','09 Dec','₹15,000','Expiring'],
    ['RS-0718','Sri Lakshmi Wholesale Plants','Marigold × 1,200','06 Dec','₹10,000','Expiring'],
    ['RS-0702','Anil Kumar','Ficus Bonsai × 3','01 Dec','₹2,000','Expired']
  ],
  purchases: [
    ['PO-0612','Godavari Agro Inputs','Cocopeat 5 kg × 600','₹1,08,000','06 Dec','—','In transit'],
    ['PO-0611','Konaseema Seedlings','Areca seedlings × 5,000','₹1,75,000','08 Dec','—','Approved'],
    ['PO-0609','Rayalaseema Pots & Planters','Terracotta 8 in × 4,000','₹1,40,000','02 Dec','GRN-0327','Received'],
    ['PO-0607','Deccan Fertilizers','NPK 19:19:19 × 80 bags','₹96,000','30 Nov','GRN-0321','Partial'],
    ['PO-0604','Pune Bonsai House','Ficus bonsai × 30','₹54,000','27 Nov','GRN-0318','Completed']
  ],
  suppliers: [
    ['Konaseema Seedlings','Palm & fruit seedlings','Amalapuram','4.7 / 5','₹1.75 L','Active'],
    ['Godavari Agro Inputs','Cocopeat, soil mix','Rajahmundry','4.4 / 5','₹2.1 L','Active'],
    ['Rayalaseema Pots & Planters','Terracotta, ceramic','Kurnool','4.1 / 5','₹1.4 L','Active'],
    ['Deccan Fertilizers','Fertilizer, pesticide','Hyderabad','4.5 / 5','₹96,000','Active'],
    ['Pune Bonsai House','Bonsai specimens','Pune','3.8 / 5','—','Pending']
  ],
  transfers: [
    ['TR-0418','Kadiyam','Hyderabad','Areca Palm × 600','₹2,70,000','03 Dec','In transit'],
    ['TR-0417','Kadiyam','Visakhapatnam','Hibiscus × 1,000','₹1,20,000','04 Dec','In transit'],
    ['TR-0416','Visakhapatnam','Hyderabad','Peace Lily × 150','₹48,000','—','Pending'],
    ['TR-0414','Kadiyam','Visakhapatnam','Neem × 800','₹1,12,000','29 Nov','Received'],
    ['TR-0411','Kadiyam','Hyderabad','Rose × 400','₹60,000','26 Nov','Damaged']
  ],
  delivery: [
    ['DL-2207','AP 05 TK 4412 · 14 ft','Nagaraju','Seaview Grand Hotel','Areca × 120','—','Dispatched'],
    ['DL-2206','AP 05 TB 9087 · 20 ft crane','Srinu','Green Vista site','Royal Palm × 8','—','Loading'],
    ['DL-2205','TS 09 UA 2231 · pickup','Imran','3 home deliveries','42 plants','Photo + OTP','Delivered'],
    ['DL-2204','AP 39 TC 1180 · 14 ft','Raju','Meridian School','Mango × 120','Signature','Delivered'],
    ['DL-2203','AP 05 TK 4412 · 14 ft','Nagaraju','City Parks depot','Neem × 400','—','Scheduled']
  ],
  landscaping: [
    ['LP-031','Green Vista · Villa 14','Installation','₹12.6 L','₹7.9 L','Palm planting, 8 Dec','Installing'],
    ['LP-030','Seaview Grand Hotel','Estimate','₹6.4 L','—','Send quotation','Site visit'],
    ['LP-028','Meridian School','Installation','₹4.8 L','₹4.1 L','Customer walk-through','Installing'],
    ['LP-026','Prakash Constructions','Enquiry','₹38.0 L','—','Site visit, 9 Dec','New'],
    ['LP-022','Sunrise Apartments','Handover','₹9.2 L','₹6.0 L','Completion report','Completed']
  ],
  export: [
    ['EX-0092','Al Barsha Gardens LLC','UAE','AED 43,200','4 of 5 · phytosanitary pending','12 Dec','Awaiting docs'],
    ['EX-0091','Kigali Fresh Blooms','Rwanda','USD 3,700','5 of 5','15 Dec','Confirmed'],
    ['EX-0089','Lagos Green Mart','Nigeria','USD 9,150','6 of 6','28 Nov','In transit'],
    ['EX-0086','Al Barsha Gardens LLC','UAE','AED 38,900','5 of 5','14 Nov','Delivered'],
    ['EX-0084','Thames Indoor Plants','United Kingdom','GBP 6,400','3 of 7','—','Draft']
  ],
  finance: [
    ['RC-5521','Payment receipt','Green Vista Landscapes','Kadiyam','₹2,00,000','04 Dec','Cleared'],
    ['INV-26-4470','GST invoice','Seaview Grand Hotel','Visakhapatnam','₹54,000','04 Dec','Paid'],
    ['PV-3310','Supplier payment','Rayalaseema Pots & Planters','Kadiyam','₹1,40,000','03 Dec','Pending'],
    ['CN-0214','Credit note','Sri Lakshmi Wholesale Plants','Kadiyam','₹6,200','02 Dec','Approved'],
    ['INV-26-4391','GST invoice','City Parks Department','Kadiyam','₹1,12,000','18 Nov','Overdue']
  ],
  employees: [
    ['Lakshmi K.','Gardener','Kadiyam','6 am – 2 pm','5','Present'],
    ['Ramana M.','Gardener','Kadiyam','8 am – 5 pm','3','Present'],
    ['Suresh P.','Storekeeper','Kadiyam','9 am – 6 pm','4','Present'],
    ['Divya S.','Receptionist','Visakhapatnam','9 am – 6 pm','—','Present'],
    ['Venkat R.','Nursery worker','Kadiyam','6 am – 2 pm','2','On leave'],
    ['Imran','Driver','Hyderabad','8 am – 5 pm','1','Absent']
  ],
  tasks: [
    ['Count royal palms · stock audit','Suresh P.','Large trees D','Today 5 pm','Urgent','Pending'],
    ['Load DL-2206 with crane','Srinu','Loading bay','Today 11 am','Urgent','Processing'],
    ['Label new areca batch with QR','Venkat R.','Propagation E','Tomorrow','Normal','Pending'],
    ['Clean shade net','Ramana M.','Shade house B','Yesterday','Normal','Overdue'],
    ['Morning watering','Lakshmi K.','Shade house B','Today 7 am','Routine','Done']
  ],
  reports: [
    ['Plant inventory & valuation','Inventory','Today','Daily 8 am','PDF, Excel'],
    ['Stock ageing & slow movers','Inventory','Yesterday','Weekly Mon','Excel'],
    ['Branch comparison','Business','Today','Weekly Mon','PDF'],
    ['Plant mortality & loss reasons','Plant health','01 Dec','Monthly','PDF'],
    ['Lead conversion','CRM','30 Nov','—','PDF'],
    ['Outstanding payments','Finance','Today','Daily 8 am','Excel'],
    ['Employee productivity','Workforce','28 Nov','Monthly','PDF']
  ],
  alerts: [
    ['Rose stock below minimum at Kadiyam','Inventory','10 min ago','Urgent','New'],
    ['QT-2291 needs your approval · 12% discount','Quotations','1 hr ago','Urgent','New'],
    ['Phytosanitary certificate pending · EX-0092','Export','2 hr ago','Urgent','New'],
    ['Rain expected after 6 pm · skip evening watering in open field','Weather','3 hr ago','Normal','New'],
    ['INV-26-4391 overdue by 17 days','Finance','Today','Normal','New'],
    ['TR-0414 received in full','Transfers','Yesterday','Routine','Read']
  ],
  integrations: [
    ['WhatsApp Business API','Invoices, quotations, reminders','2 min ago','Connected'],
    ['Email (SMTP)','Quotations and reports','5 min ago','Connected'],
    ['UPI / card payment gateway','POS and online payments','1 min ago','Connected'],
    ['Accounting export','Vouchers and GST returns','Today 8:00 am','Connected'],
    ['Thermal printer & QR scanner','POS billing, labels','Live','Connected'],
    ['Shipping & freight','Export shipment tracking','—','Not connected'],
    ['Greenhouse sensors (IoT)','Temperature, humidity, soil moisture','—','Not connected']
  ],
  setup: [
    ['Business Owner','Command centre','Full access','Full access','Full access','Everything','All nurseries'],
    ['Branch Manager','Branch','Full access','Full access','View','Discounts up to 15%, transfers','Own nursery'],
    ['Receptionist','Sales desk','View','Bill, quote','—','—','Own nursery'],
    ['Inventory Manager','Stock','Full access','—','—','Adjustments, write-offs','Own nursery'],
    ['Nursery Worker','My tasks','Record only','—','—','—','Assigned zones'],
    ['Accountant','Finance','View','View','Full access','Payments','All nurseries'],
    ['Export Manager','Export','View','Export quotes','Export invoices','Export documents','All nurseries'],
    ['Auditor','Read-only','View','View','View','—','All nurseries']
  ]
};

const { normalizeBagSize } = require('../lib/catalogueEngine');

function ensureCol(db, table, col, defSql) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
  }
}

function migrateSchema(db) {
  ensureCol(db, 'customers', 'phone', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'customers', 'email', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'customers', 'address', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'quotations', 'customer_id', 'INTEGER');
  ensureCol(db, 'quotations', 'notes', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'quotations', 'show_stock_public', 'INTEGER NOT NULL DEFAULT 0');
  ensureCol(db, 'quotations', 'pricing_locked', 'INTEGER NOT NULL DEFAULT 0');
  ensureCol(db, 'quotation_items', 'variant_id', 'INTEGER');
  ensureCol(db, 'quotation_items', 'bag_size', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'quotation_items', 'pot_id', 'INTEGER');
  ensureCol(db, 'quotation_items', 'pot_name', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'quotation_items', 'pot_price', 'REAL NOT NULL DEFAULT 0');
  ensureCol(db, 'quotation_items', 'loading_charge', 'REAL NOT NULL DEFAULT 0');
  ensureCol(db, 'quotation_items', 'plant_rate', 'REAL NOT NULL DEFAULT 0');
  ensureCol(db, 'invoices', 'loading_total', 'REAL NOT NULL DEFAULT 0');
  ensureCol(db, 'invoices', 'pot_total', 'REAL NOT NULL DEFAULT 0');
  ensureCol(db, 'invoices', 'quotation_id', 'TEXT');
  ensureCol(db, 'invoices', 'customer_phone', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'invoices', 'customer_address', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'invoices', 'gst_pct', 'REAL NOT NULL DEFAULT 5');
  ensureCol(db, 'invoices', 'transport_total', 'REAL NOT NULL DEFAULT 0');
  ensureCol(db, 'invoices', 'split_payments_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureCol(db, 'invoice_items', 'variant_id', 'INTEGER');
  ensureCol(db, 'invoice_items', 'bag_size', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'invoice_items', 'sku', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'invoice_items', 'pot_id', 'INTEGER');
  ensureCol(db, 'invoice_items', 'pot_name', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'invoice_items', 'pot_price', 'REAL NOT NULL DEFAULT 0');
  ensureCol(db, 'invoice_items', 'loading_charge', 'REAL NOT NULL DEFAULT 0');
  ensureCol(db, 'stock_ledger', 'variant_id', 'INTEGER');
  ensureCol(db, 'stock_ledger', 'bag_size', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'stock_ledger', 'pot_id', 'INTEGER');
  ensureCol(db, 'invoices', 'invoice_title', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'invoices', 'invoice_date', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'invoices', 'paid_status', "TEXT NOT NULL DEFAULT 'Paid'");
  ensureCol(db, 'plants', 'descr', "TEXT NOT NULL DEFAULT ''");
  ensureCol(db, 'variant_images', 'is_primary', 'INTEGER NOT NULL DEFAULT 0');
  ensureCol(db, 'plant_variants', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  db.exec("UPDATE invoices SET invoice_date = substr(created_at, 1, 10) WHERE invoice_date = '' OR invoice_date IS NULL;");
  db.exec("UPDATE invoices SET paid_status = 'Pending' WHERE pay_method = 'Credit' AND paid_status = 'Paid';");
}

function seedEnhancements(db) {
  // Loading charge defaults
  const lcrCount = db.prepare('SELECT COUNT(*) AS c FROM loading_charge_rules').get().c;
  if (lcrCount === 0) {
    const insLcr = db.prepare('INSERT INTO loading_charge_rules (bag_size, default_loading_charge, descr) VALUES (?, ?, ?)');
    [
      ['8x9', 5, 'Small polybag · light handling'],
      ['9x10', 7, 'Standard retail bag'],
      ['11x11', 10, 'Medium bag · standard labour'],
      ['13x13', 15, 'Large bag · two-hand carry'],
      ['15x15', 25, 'Heavy container bag'],
      ['22x22', 50, 'Mature specimen bag'],
      ['25x25', 75, 'Jumbo rootball · trolley required'],
      ['Field', 150, 'Specimen tree · crane / skid loader'],
      ['Ceramic', 40, 'Bonsai ceramic tray · fragile']
    ].forEach(r => insLcr.run(...r));
  }

  // Pots catalogue
  const potCount = db.prepare('SELECT COUNT(*) AS c FROM pots').get().c;
  if (potCount === 0) {
    const insPot = db.prepare('INSERT INTO pots (name, sku, size_label, material, price, loading_charge, stock, res, min_stock, compatible_bags, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)');
    [
      ['Terracotta Decorative Pot', 'POT-TC-10', '8-11 in', 'Terracotta', 120, 5, 1200, 50, 150, '8x9,9x10,11x11'],
      ['Decorative Pot (Ceramic)', 'POT-CR-15', '11-15 in', 'Ceramic', 150, 10, 650, 20, 100, '11x11,13x13,15x15'],
      ['Matte Slate Planter', 'POT-SL-15', '13-15 in', 'Composite', 220, 15, 400, 0, 60, '13x13,15x15'],
      ['Royal Outdoor Planter', 'POT-FB-25', '22-25 in', 'Fiber', 650, 30, 120, 0, 25, '22x22,25x25,Field'],
      ['Heavy-Duty Grow Bag', 'POT-GB-10', '8-11 in', 'HDPE', 35, 2, 2400, 0, 300, '8x9,9x10,11x11']
    ].forEach(p => insPot.run(...p));
  }

  // Enrich customer contacts if missing
  const custContacts = {
    'Green Vista Landscapes': ['9848011223', 'procurement@greenvista.in', 'Madhurawada, Visakhapatnam'],
    'Al Barsha Gardens LLC': ['+971504428810', 'imports@albarshagardens.ae', 'Al Barsha 2, Dubai, UAE'],
    'Seaview Grand Hotel': ['9848099881', 'horticulture@seaviewgrand.in', 'Beach Road, Visakhapatnam'],
    'City Parks Department': ['9440122334', 'parks@rajahmundrymc.gov.in', 'Danavaipeta, Rajahmundry'],
    'Sravani R.': ['9000123456', 'sravani.r@example.com', 'Jubilee Hills, Hyderabad'],
    'Sri Lakshmi Wholesale Plants': ['9849234567', 'orders@srilakshmiplants.in', 'Auto Nagar, Vijayawada']
  };
  const updCust = db.prepare("UPDATE customers SET phone = ?, email = ?, address = ? WHERE name = ? AND (phone = '' OR phone IS NULL)");
  for (const [nm, info] of Object.entries(custContacts)) {
    updCust.run(info[0], info[1], info[2], nm);
  }

  // Variants for every plant
  const varCount = db.prepare('SELECT COUNT(*) AS c FROM plant_variants').get().c;
  if (varCount === 0) {
    const plants = db.prepare('SELECT * FROM plants ORDER BY id ASC').all();
    const insVar = db.prepare(`INSERT INTO plant_variants
      (plant_id, bag_size, sku, price, loading_charge, stock, res, min_stock, max_stock, reorder_qty, preferred_supplier, replenishment_days, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`);
    const insHist = db.prepare(`INSERT INTO variant_pricing_history
      (variant_id, plant_id, bag_size, old_price, new_price, old_loading, new_loading, changed_by, reason)
      VALUES (?, ?, ?, NULL, ?, NULL, ?, 'System', 'Initial catalog pricing')`);

    for (const p of plants) {
      let defs = [];
      if (p.id === 0) {
        // Illustrative Areca Palm variants matching Change Request specs
        defs = [
          ['8x9', 80, 5, 500, 50, 100, 600, 200, 'Konaseema Seedlings', 5],
          ['9x10', 120, 7, 450, 50, 100, 600, 200, 'Konaseema Seedlings', 5],
          ['11x11', 180, 10, 250, 50, 80, 500, 150, 'Konaseema Seedlings', 7],
          ['13x13', 250, 15, 320, 50, 80, 450, 150, 'Konaseema Seedlings', 7],
          ['15x15', 400, 25, 80, 0, 100, 400, 200, 'Konaseema Seedlings', 7],
          ['22x22', 900, 50, 480, 50, 60, 500, 100, 'Konaseema Seedlings', 10],
          ['25x25', 1500, 75, 320, 50, 50, 400, 80, 'Konaseema Seedlings', 14]
        ];
      } else if (p.id === 4) {
        // Hibiscus including 9x10 (150 stock)
        defs = [
          ['9x10', 90, 7, 150, 0, 200, 800, 250, 'Konaseema Seedlings', 5],
          ['11x11', 120, 10, 1400, 100, 150, 1800, 300, 'Konaseema Seedlings', 5],
          ['13x13', 175, 15, 1150, 50, 100, 1400, 200, 'Konaseema Seedlings', 7],
          ['15x15', 240, 25, 500, 50, 80, 700, 150, 'Konaseema Seedlings', 7]
        ];
      } else if (p.id === 5) {
        defs = [
          ['9x10', 90, 7, 2100, 150, 250, 2500, 500, 'Konaseema Seedlings', 5],
          ['11x11', 130, 10, 1400, 150, 200, 1800, 300, 'Konaseema Seedlings', 7],
          ['15x15', 210, 25, 600, 50, 100, 800, 200, 'Konaseema Seedlings', 7]
        ];
      } else if (['Seeds', 'Pots', 'Garden materials'].includes(p.cat)) {
        const bSize = normalizeBagSize(p.pot !== '—' ? p.pot : p.height) || 'Unit';
        defs = [[bSize, p.price, p.cat === 'Garden materials' ? 5 : 0, p.stock, p.res, p.min_stock, Math.max(p.stock * 2, 200), Math.max(50, Math.round(p.min_stock * 1.5)), 'Godavari Agro Inputs', 4]];
      } else if (p.trk === 'Serialized') {
        const b1 = p.pot === 'Field' ? '22x22' : 'Ceramic';
        const b2 = p.pot === 'Field' ? '25x25' : '15x15';
        defs = [
          [b1, p.price, p.pot === 'Field' ? 150 : 40, p.stock, p.res, p.min_stock, Math.max(40, p.stock * 2), 10, 'Konaseema Seedlings', 14],
          [b2, Math.round(p.price * 1.35), p.pot === 'Field' ? 200 : 50, 0, 0, 5, 20, 5, 'Konaseema Seedlings', 21]
        ];
      } else {
        const s1 = Math.round(p.stock * 0.55);
        const s2 = Math.round(p.stock * 0.30);
        const s3 = Math.max(0, p.stock - s1 - s2);
        const r1 = Math.round(p.res * 0.55);
        const r2 = Math.round(p.res * 0.30);
        const r3 = Math.max(0, p.res - r1 - r2);
        const sup = p.cat === 'Bonsai' ? 'Pune Bonsai House' : 'Konaseema Seedlings';
        defs = [
          ['8x9', Math.max(15, Math.round(p.price * 0.72)), 5, s1, r1, Math.max(20, Math.round(p.min_stock * 0.5)), Math.max(300, s1 * 2), Math.max(50, Math.round(p.min_stock * 0.5)), sup, 5],
          ['11x11', p.price, 10, s2, r2, Math.max(15, Math.round(p.min_stock * 0.3)), Math.max(200, s2 * 2), Math.max(40, Math.round(p.min_stock * 0.4)), sup, 7],
          ['15x15', Math.round(p.price * 1.5), 25, s3, r3, Math.max(10, Math.round(p.min_stock * 0.2)), Math.max(150, s3 * 2), Math.max(25, Math.round(p.min_stock * 0.3)), sup, 10]
        ];
      }

      defs.forEach((d, idx) => {
        const bag = normalizeBagSize(d[0]);
        const sku = `${p.code.replace(/[^A-Z0-9]/gi, '')}-${bag.toUpperCase()}`;
        const info = insVar.run(p.id, bag, sku, d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9]);
        if (idx === 0 || p.id === 0) {
          insHist.run(info.lastInsertRowid, p.id, bag, d[1], d[2]);
        }
      });
    }

    // Backfill variant_id & pricing breakdown on existing seeded quotation_items
    const qItems = db.prepare('SELECT * FROM quotation_items WHERE variant_id IS NULL').all();
    const updQi = db.prepare('UPDATE quotation_items SET variant_id = ?, bag_size = ?, plant_rate = ?, loading_charge = ? WHERE id = ?');
    for (const qi of qItems) {
      const v = db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? ORDER BY id ASC LIMIT 1').get(qi.plant_id);
      if (v) {
        updQi.run(v.id, v.bag_size, qi.rate, v.loading_charge, qi.id);
      }
    }
  }

  // Seed realistic stored invoices across Today, Last 7 days & Last 1 month when empty
  const invCount = db.prepare('SELECT COUNT(*) AS c FROM invoices').get().c;
  if (invCount === 0) {
    const dayIso = off => {
      const d = new Date(Date.now() + off * 86400000);
      return d.toISOString().slice(0, 10);
    };
    const insInv = db.prepare(`INSERT INTO invoices (
      invoice_no, invoice_title, invoice_date, customer, customer_phone, customer_address,
      pay_method, paid_status, disc_pct, gst_pct, subtotal, offer_savings, discount_amt,
      tax_amt, total, loading_total, pot_total, transport_total, split_payments_json,
      nursery_id, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insInvItem = db.prepare(`INSERT INTO invoice_items (
      invoice_no, plant_id, plant_name, qty, price, variant_id, bag_size,
      sku, pot_id, pot_name, pot_price, loading_charge
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

    const seedInvs = [
      {
        no: 'INV-26-4470', title: 'Morning Villa Patio Order', off: 0, time: '09:15:00',
        cust: 'Ramesh Landscaping', phone: '98480 44120', addr: 'MVP Colony, Visakhapatnam',
        pay: 'UPI', status: 'Paid', disc: 0, gst: 5, loading: 350, pot: 450, transport: 200,
        splits: [], nursery: 1, by: 'Receptionist',
        items: [{ pname: 'Areca Palm', name: 'Areca Palm (15×15)', qty: 10, rate: 400, bag: '15×15', potName: 'Ceramic Planter', potPrice: 150, load: 25 }]
      },
      {
        no: 'INV-26-4469', title: 'Counter Walk-in · Flowers & Pots', off: 0, time: '11:05:00',
        cust: 'Walk-in customer', phone: '99123 77810', addr: 'Kadiyam Counter 1',
        pay: 'Cash', status: 'Paid', disc: 0, gst: 0, loading: 80, pot: 300, transport: 0,
        splits: [], nursery: 1, by: 'Receptionist',
        items: [{ pname: 'Hibiscus', name: 'Hibiscus (11×11)', qty: 12, rate: 140, bag: '11×11', potName: 'Terracotta 10"', potPrice: 90, load: 8 }]
      },
      {
        no: 'INV-26-4468', title: 'Resort Avenue Palms Lot', off: 0, time: '14:20:00',
        cust: 'Seaview Grand Hotel', phone: '98490 33219', addr: 'Beach Road, Visakhapatnam',
        pay: 'Split', status: 'Paid', disc: 5, gst: 5, loading: 600, pot: 0, transport: 850,
        splits: [{ method: 'Cash', amount: 12000 }, { method: 'UPI', amount: 17118 }], nursery: 2, by: 'Manager',
        items: [{ pname: 'Royal Palm', name: 'Royal Palm (22×22)', qty: 12, rate: 2200, bag: '22×22', potName: '', potPrice: 0, load: 50 }]
      },
      {
        no: 'INV-26-4467', title: 'Studio Indoor Desk Plants', off: 0, time: '16:10:00',
        cust: 'TechPark Interiors', phone: '90001 55210', addr: 'HITEC City, Hyderabad',
        pay: 'Card', status: 'Paid', disc: 0, gst: 5, loading: 150, pot: 900, transport: 350,
        splits: [], nursery: 3, by: 'Owner',
        items: [{ pname: 'Snake Plant', name: 'Snake Plant (9×10)', qty: 20, rate: 180, bag: '9×10', potName: 'Matte White Pot', potPrice: 120, load: 7 }]
      },
      {
        no: 'INV-26-4466', title: 'Municipal Park Saplings Credit', off: 0, time: '17:05:00',
        cust: 'Green Vista Landscapes', phone: '98480 11223', addr: 'Madhurawada, Visakhapatnam',
        pay: 'Credit', status: 'Pending', disc: 0, gst: 5, loading: 450, pot: 0, transport: 600,
        splits: [], nursery: 1, by: 'Owner',
        items: [{ pname: 'Areca Palm', name: 'Areca Palm (15×15)', qty: 30, rate: 400, bag: '15×15', potName: '', potPrice: 0, load: 25 }]
      },
      {
        no: 'INV-26-4465', title: 'Weekly Garden Maintenance Supply', off: -2, time: '12:30:00',
        cust: 'Meridian School', phone: '94401 88100', addr: 'Rajahmundry Highway',
        pay: 'UPI', status: 'Paid', disc: 5, gst: 5, loading: 280, pot: 0, transport: 400,
        splits: [], nursery: 1, by: 'Manager',
        items: [{ pname: 'Hibiscus', name: 'Hibiscus (9×10)', qty: 40, rate: 95, bag: '9×10', potName: '', potPrice: 0, load: 7 }]
      },
      {
        no: 'INV-26-4464', title: 'Farmhouse Boundary Trees', off: -4, time: '15:45:00',
        cust: 'Surya Estates', phone: '99890 12004', addr: 'Anakapalli Road',
        pay: 'Credit', status: 'Pending', disc: 0, gst: 5, loading: 700, pot: 0, transport: 1200,
        splits: [], nursery: 2, by: 'Owner',
        items: [{ pname: 'Royal Palm', name: 'Royal Palm (22×22)', qty: 8, rate: 2200, bag: '22×22', potName: '', potPrice: 0, load: 50 }]
      },
      {
        no: 'INV-26-4463', title: 'Weekend Counter Flowering Rush', off: -6, time: '10:40:00',
        cust: 'Anitha Reddy', phone: '97012 44509', addr: 'Bhimavaram',
        pay: 'Cash', status: 'Paid', disc: 0, gst: 0, loading: 120, pot: 450, transport: 0,
        splits: [], nursery: 1, by: 'Receptionist',
        items: [{ pname: 'Hibiscus', name: 'Hibiscus (11×11)', qty: 18, rate: 140, bag: '11×11', potName: 'Terracotta 10"', potPrice: 90, load: 8 }]
      },
      {
        no: 'INV-26-4462', title: 'Monthly Corporate Campus Restock', off: -16, time: '13:15:00',
        cust: 'City Parks Department', phone: '94400 77001', addr: 'Gachibowli, Hyderabad',
        pay: 'Card', status: 'Paid', disc: 10, gst: 5, loading: 950, pot: 1800, transport: 1500,
        splits: [], nursery: 3, by: 'Owner',
        items: [{ pname: 'Snake Plant', name: 'Snake Plant (11×11)', qty: 60, rate: 220, bag: '11×11', potName: 'Matte White Pot', potPrice: 120, load: 10 }]
      }
    ];

    for (const inv of seedInvs) {
      const dStr = dayIso(inv.off);
      const plantSub = inv.items.reduce((s, it) => s + it.qty * it.rate, 0);
      const subtotal = plantSub + inv.pot + inv.loading + inv.transport;
      const discAmt = Math.round(plantSub * (inv.disc / 100));
      const taxable = Math.max(0, subtotal - discAmt);
      const taxAmt = Math.round(taxable * (inv.gst / 100));
      const total = taxable + taxAmt;
      let splits = inv.splits;
      if (inv.pay === 'Split' && splits.length === 2) {
        const half = Math.round(total * 0.4);
        splits = [{ method: 'Cash', amount: half }, { method: 'UPI', amount: total - half }];
      }
      insInv.run(
        inv.no, inv.title, dStr, inv.cust, inv.phone, inv.addr,
        inv.pay, inv.status, inv.disc, inv.gst, subtotal, 0, discAmt,
        taxAmt, total, inv.loading, inv.pot, inv.transport, JSON.stringify(splits),
        inv.nursery, inv.by, `${dStr} ${inv.time}`
      );
      for (const it of inv.items) {
        const pl = db.prepare('SELECT id, code FROM plants WHERE name = ? LIMIT 1').get(it.pname) || db.prepare('SELECT id, code FROM plants ORDER BY id ASC LIMIT 1').get();
        const v = pl ? db.prepare('SELECT id, sku FROM plant_variants WHERE plant_id = ? LIMIT 1').get(pl.id) : null;
        insInvItem.run(
          inv.no, pl ? pl.id : 0, it.name, it.qty, it.rate,
          v ? v.id : null, it.bag, v ? v.sku : (pl ? pl.code : ''), null, it.potName, it.potPrice, it.load
        );
      }
    }
  }
}

function initDb(opts = {}) {
  const dbPath = opts.dbPath || path.join(__dirname, '..', 'data', 'greenos.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  if (opts.reset && fs.existsSync(dbPath)) {
    fs.unlinkSync(dbPath);
  }

  const db = new DatabaseSync(dbPath);
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);
  migrateSchema(db);

  // Ensure default staff users exist idempotently
  const insUser = db.prepare('INSERT OR IGNORE INTO users (mobile, name, role, nursery_id, pin_hash) VALUES (?, ?, ?, ?, ?)');
  [
    ['9848000001', 'Ravi Teja', 'owner', 0, hashPin('1234')],
    ['9848000002', 'Padmaja D.', 'manager', 2, hashPin('1234')],
    ['9848000003', 'Divya S.', 'reception', 2, hashPin('1234')],
    ['9848000004', 'Lakshmi K.', 'worker', 1, hashPin('1234')]
  ].forEach(u => insUser.run(...u));

  const count = db.prepare('SELECT COUNT(*) AS c FROM plants').get().c;
  if (count > 0) {
    seedEnhancements(db);
    return db;
  }

  db.exec('BEGIN');
  try {
    // 1. Nurseries
    const insNur = db.prepare(`INSERT INTO nurseries (id, name, city, scale, art_type, revenue_month, employees_count, hours, manager_name, share, health_pct) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insNur.run(1, 'Kadiyam Mega Nursery', 'Kadiyam, East Godavari', 'Mega · production + wholesale', 'coconut', 15.1, 52, '6 am – 6 pm', 'Srinivas Rao', 0.58, 97);
    insNur.run(2, 'Visakhapatnam Garden Centre', 'Madhurawada, Visakhapatnam', 'Medium · retail + landscaping', 'leafy', 7.1, 22, '8 am – 8 pm', 'Padmaja D.', 0.27, 95);
    insNur.run(3, 'Hyderabad Plant Studio', 'Kondapur, Hyderabad', 'Small · premium retail', 'orchid', 3.9, 12, '9 am – 9 pm', 'Farhan A.', 0.15, 98);

    // 2. Plants + per-nursery stock + initial stock ledger
    const insPlant = db.prepare(`INSERT INTO plants (id, name, sci, te, cat, sub, ty, col, price, stock, res, min_stock, sun, wat, height, pot, trk, code, loc, img) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`);
    const insPns = db.prepare(`INSERT INTO plant_nursery_stock (plant_id, nursery_id, stock, res) VALUES (?, ?, ?, ?)`);
    const insLed = db.prepare(`INSERT INTO stock_ledger (plant_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?)`);

    RAW_PLANTS.forEach((a, i) => {
      const sub = a[15] || SUB[a[4]] || a[3];
      const trk = a[14] === 'S' ? 'Serialized' : 'Batch';
      const code = (a[14] === 'S' ? 'KDM-S-' : 'KDM-B-') + String(412 + i * 97).padStart(5, '0');
      const loc = 'KDM-Z' + (i % 5 + 1) + '-B' + (i % 4 + 1) + '-R' + String(i * 3 % 12 + 1).padStart(2, '0');
      const stock = a[7];
      const res = a[8];

      insPlant.run(i, a[0], a[1], a[2], a[3], sub, a[4], a[5] || null, a[6], stock, res, a[9], a[10], a[11], a[12], a[13], trk, code, loc);

      // Distribute across 3 nurseries proportionally (0.58, 0.27, remainder)
      const s1 = Math.round(stock * 0.58);
      const s2 = Math.round(stock * 0.27);
      const s3 = Math.max(0, stock - s1 - s2);
      const r1 = Math.round(res * 0.58);
      const r2 = Math.round(res * 0.27);
      const r3 = Math.max(0, res - r1 - r2);
      insPns.run(i, 1, s1, r1);
      insPns.run(i, 2, s2, r2);
      insPns.run(i, 3, s3, r3);

      insLed.run(i, '28 Nov, 10:12', 'Stock receipt', Math.round(stock * 0.2) || 2, 'Suresh P.', 'GRN-0' + (310 + i));
      insLed.run(i, '02 Dec, 16:40', 'Sale', -(Math.round(stock * 0.03) || 1), 'Divya (POS)', 'INV-26-' + (4410 + i));
    });

    // 3. Leads
    const insLead = db.prepare(`INSERT INTO leads (name, detail, src, val, stage, followup) VALUES (?, ?, ?, ?, ?, ?)`);
    [
      ['Green Vista Landscapes','Villa project · 24 royal palms','Referral',444000,'Negotiation','Mon 7 Dec'],
      ['Al Barsha Gardens LLC','Ornamentals for Dubai retail','Export',980000,'Quotation sent','Tue 8 Dec'],
      ['Sravani R.','Balcony garden set','Walk-in',6400,'New','Today'],
      ['Seaview Grand Hotel','Lobby indoor plants on rental','Website',185000,'Contacted','Wed 9 Dec'],
      ['City Parks Department','800 neem avenue saplings','Phone',112000,'Quotation sent','Thu 10 Dec'],
      ['Prakash Constructions','Gated community avenue trees','WhatsApp',1260000,'New','Today'],
      ['Kigali Fresh Blooms','Trial order · bougainvillea','Export',310000,'Contacted','Fri 11 Dec'],
      ['Anil Kumar','Terrace fruit plants','WhatsApp',9800,'Won','—'],
      ['Meridian School','Campus greening','Referral',240000,'Won','—']
    ].forEach(l => insLead.run(...l));

    // 4. Customers
    const insCust = db.prepare(`INSERT INTO customers (name, ctype, location, ltv, outstanding, status) VALUES (?, ?, ?, ?, ?, ?)`);
    [
      ['Green Vista Landscapes','Landscape company','Visakhapatnam','₹38.4 L','₹2.2 L','Active'],
      ['Al Barsha Gardens LLC','Export customer','Dubai, UAE','₹1.12 Cr','₹9.8 L','Active'],
      ['Seaview Grand Hotel','Corporate','Visakhapatnam','₹6.9 L','—','Active'],
      ['City Parks Department','Institutional','Rajahmundry','₹21.5 L','₹1.1 L','Active'],
      ['Sravani R.','Individual','Hyderabad','₹18,400','—','Active'],
      ['Sri Lakshmi Wholesale Plants','Wholesale buyer','Vijayawada','₹54.0 L','₹3.6 L','Active']
    ].forEach(c => insCust.run(...c));

    // 5. Quotations
    const insQt = db.prepare(`INSERT INTO quotations (id, customer, dt, valid_until, status, disc, transport, loading, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insQi = db.prepare(`INSERT INTO quotation_items (quotation_id, plant_id, qty, rate) VALUES (?, ?, ?, ?)`);
    [
      {id:'QT-2291',cu:'Green Vista Landscapes',dt:'03 Dec 2026',va:'18 Dec 2026',st:'Draft',ln:[[1,24,18500],[10,60,140],[16,120,130]],disc:12,tr:28000,lo:6500},
      {id:'QT-2290',cu:'City Parks Department',dt:'02 Dec 2026',va:'17 Dec 2026',st:'Sent',ln:[[10,800,140]],disc:0,tr:9000,lo:3000},
      {id:'QT-2288',cu:'Seaview Grand Hotel',dt:'30 Nov 2026',va:'15 Dec 2026',st:'Approved',ln:[[0,120,450],[2,40,850],[17,60,320]],disc:5,tr:2500,lo:0},
      {id:'QT-2283',cu:'Meridian School',dt:'24 Nov 2026',va:'09 Dec 2026',st:'Won',ln:[[10,300,140],[8,120,350],[4,400,120]],disc:8,tr:6000,lo:2000}
    ].forEach((q, idx) => {
      insQt.run(q.id, q.cu, q.dt, q.va, q.st, q.disc, q.tr, q.lo, idx + 1);
      q.ln.forEach(l => insQi.run(q.id, l[0], l[1], l[2]));
    });

    // 6. Care tasks
    const insTask = db.prepare(`INSERT INTO care_tasks (task_type, title, zone, worker, due, done) VALUES (?, ?, ?, ?, ?, ?)`);
    [
      ['Watering','Morning watering · drip check','Shade house B','Lakshmi K.','7:00 am',1],
      ['Watering','Evening watering · palms','Open field C','Ramana M.','4:00 pm',0],
      ['Fertilizer','NPK 19:19:19 foliar spray','Greenhouse A','Lakshmi K.','9:30 am',0],
      ['Pruning','Shape bougainvillea standards','Open field C','Ramana M.','11:00 am',0],
      ['Pest control','Neem oil spray · mealybug','Shade house B','Lakshmi K.','10:00 am',0],
      ['Repotting','Areca 6 in → 8 in · 400 nos','Propagation E','Venkat R.','2:00 pm',0],
      ['Inspection','Quarantine lot day-7 check','Storage & quarantine','Dr. Anitha','12:00 pm',1]
    ].forEach(t => insTask.run(...t));

    // 7. Nursery zones (Kadiyam + Visakhapatnam + Hyderabad)
    const insZone = db.prepare(`INSERT INTO nursery_zones (nursery_id, zone_key, code, name, descr, plants_count, capacity, health_pct, tasks_count, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    [
      [1,'gh','KDM-Z1','Greenhouse A','Indoor & foliage',18400,22000,98,2,''],
      [1,'sh','KDM-Z2','Shade house B','Flowering & ornamentals',41200,45000,95,3,'k2'],
      [1,'fc','KDM-Z3','Open field C','Palms & avenue saplings',28600,40000,97,2,''],
      [1,'pr','KDM-Z5','Propagation E','Seed trays, cuttings, grafts',15300,20000,91,1,'k2'],
      [1,'lt','KDM-Z4','Large trees D','Serialized trees & royal palms',1240,1600,99,0,'k3'],
      [1,'st','KDM-ST','Storage & quarantine','Inputs, pots, new arrivals',60,200,100,1,'k4'],
      [1,'rt','KDM-RT','Retail front','Display & POS counter',2200,3000,99,0,''],
      [1,'ld','KDM-LD','Loading bay','Dispatch & vehicles',380,800,100,0,'k5'],

      [2,'gh','VSK-Z1','Foliage Glasshouse','Indoor & air-purifying plants',9200,12000,97,1,''],
      [2,'sh','VSK-Z2','Coastal Shade House','Hibiscus, bougainvillea & ferns',18400,21000,94,2,'k2'],
      [2,'fc','VSK-Z3','Palm Avenue Yard','Areca, coconut & royal palms',14100,18000,96,1,''],
      [2,'pr','VSK-Z5','Potting Shed','Repotting & soil prep',3800,5000,92,0,'k2'],
      [2,'lt','VSK-Z4','Specimen Deck','Bonsai & mature palms',410,600,99,0,'k3'],
      [2,'st','VSK-ST','Quarantine & Tools','Pots, cocopeat & tools',120,300,100,0,'k4'],
      [2,'rt','VSK-RT','Garden Centre Front','Retail display & billing',3400,4500,98,0,''],
      [2,'ld','VSK-LD','Dispatch Gate','Customer pickups & vans',420,700,100,0,'k5'],

      [3,'gh','HYD-Z1','Studio Conservatory','Premium indoor & orchids',8100,10000,99,1,''],
      [3,'sh','HYD-Z2','Balcony & Patio Bay','Flowering & terracotta sets',10200,12500,97,1,'k2'],
      [3,'fc','HYD-Z3','Terrace Courtyard','Fruit & citrus grafts',5600,7000,96,0,''],
      [3,'pr','HYD-Z5','Care & Repot Corner','Customer repotting bench',1200,2000,95,0,'k2'],
      [3,'lt','HYD-Z4','Bonsai Gallery','Ficus bonsai & ceramic pots',240,350,99,0,'k3'],
      [3,'st','HYD-ST','Manure & Media Store','Vermicompost & potting mix',150,250,100,0,'k4'],
      [3,'rt','HYD-RT','Studio Counter','Walk-in display & UPI POS',2050,2800,99,0,''],
      [3,'ld','HYD-LD','Delivery Bay','City delivery pickups',150,400,100,0,'k5']
    ].forEach(z => insZone.run(...z));

    // 8. Social posts
    const insPost = db.prepare(`INSERT INTO social_posts (day_idx, time_label, platforms_json, plant_id, post_type, status, caption) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    [
      [0,'9:00 am',['Instagram','Facebook'],7,'Offer','Completed',null],
      [2,'6:30 pm',['Instagram'],2,'Care tip','Completed',null],
      [4,'9:00 am',['Instagram','WhatsApp Status'],24,'New arrival','Completed',null],
      [5,'6:00 pm',['Facebook','Google Business'],5,'Festival','Scheduled',null],
      [6,'10:00 am',['Instagram'],1,'New arrival','Scheduled',null]
    ].forEach(p => insPost.run(p[0], p[1], JSON.stringify(p[2]), p[3], p[4], p[5], p[6]));

    // 9. WhatsApp campaigns
    const insCamp = db.prepare(`INSERT INTO whatsapp_campaigns (title, audience, messages_count, delivered, read_count, replies, status) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    [
      ['Karthika Masam flower offer','Bought flowers in last 90 days','310','302','238','41','Completed'],
      ['New palm stock at Kadiyam','Landscape companies','42','42','37','11','Completed'],
      ['Monsoon planting reminder','All opted-in customers','1,240','1,201','842','96','Completed'],
      ['Payment reminder for November','Wholesale buyers','86','85','71','22','Completed'],
      ['Weekend indoor plant sale','Retail customers','980','—','—','—','Scheduled']
    ].forEach(c => insCamp.run(...c));

    // 10. Lead forms
    const insForm = db.prepare(`INSERT INTO lead_forms (name, channel, leads_count, status) VALUES (?, ?, ?, ?)`);
    [
      ['Website enquiry form','Customer website','61','Active'],
      ['WhatsApp chat button','Website and Instagram bio','48','Active'],
      ['Instagram lead ad · balcony garden','Instagram','27','Active'],
      ['QR poster at the nursery gate','Walk-in visitors','21','Active'],
      ['Google Business profile','Google Maps and Search','14','Active'],
      ['Referral code for landscapers','Referral','9','Active'],
      ['Facebook lead ad','Facebook','4','Pending']
    ].forEach(f => insForm.run(...f));

    // 11. Generic module records
    const insMod = db.prepare(`INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)`);
    for (const [modKey, rows] of Object.entries(MODULE_ROWS)) {
      rows.forEach((row, idx) => {
        insMod.run(modKey, JSON.stringify(row), idx + 1);
      });
    }

    // 12. App counters
    const insMeta = db.prepare(`INSERT INTO app_meta (meta_key, meta_value) VALUES (?, ?)`);
    insMeta.run('next_inv', '4471');
    insMeta.run('next_qt', '2292');
    insMeta.run('next_so', '10483');
    insMeta.run('next_nursery', '4');
    insMeta.run('next_grn', '332');

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  seedEnhancements(db);
  return db;
}

module.exports = { initDb, SUB, RAW_PLANTS, MODULE_ROWS };
