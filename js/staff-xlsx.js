/* Minimal local XLSX writer: all cells are inline strings, never formulas. */
(() => {
 const enc={encode(value){const bytes=[];for(const char of String(value)){let n=char.codePointAt(0);if(n>=0xd800&&n<=0xdfff)n=0xfffd;if(n<0x80)bytes.push(n);else if(n<0x800)bytes.push(0xc0|(n>>6),0x80|(n&63));else if(n<0x10000)bytes.push(0xe0|(n>>12),0x80|((n>>6)&63),0x80|(n&63));else bytes.push(0xf0|(n>>18),0x80|((n>>12)&63),0x80|((n>>6)&63),0x80|(n&63));}return Uint8Array.from(bytes);}};
 const xml=value=>String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
 function crc32(bytes){let c=0xffffffff;for(const b of bytes){c^=b;for(let k=0;k<8;k++)c=(c>>>1)^(-(c&1)&0xedb88320);}return (c^0xffffffff)>>>0;}
 function header(size){return new Uint8Array(size);}
 function set16(a,o,v){new DataView(a.buffer,a.byteOffset,a.byteLength).setUint16(o,v,true);}
 function set32(a,o,v){new DataView(a.buffer,a.byteOffset,a.byteLength).setUint32(o,v,true);}
 function zip(files){const parts=[],central=[];let offset=0;for(const [filename,content] of files){const name=enc.encode(filename),data=enc.encode(content),crc=crc32(data),h=header(30);set32(h,0,0x04034b50);set16(h,4,20);set32(h,14,crc);set32(h,18,data.length);set32(h,22,data.length);set16(h,26,name.length);parts.push(h,name,data);const c=header(46);set32(c,0,0x02014b50);set16(c,4,20);set16(c,6,20);set32(c,16,crc);set32(c,20,data.length);set32(c,24,data.length);set16(c,28,name.length);set32(c,42,offset);central.push(c,name);offset+=h.length+name.length+data.length;}const cdOffset=offset,cdSize=central.reduce((n,p)=>n+p.length,0),end=header(22);set32(end,0,0x06054b50);set16(end,8,files.length);set16(end,10,files.length);set32(end,12,cdSize);set32(end,16,cdOffset);const all=[...parts,...central,end],out=new Uint8Array(cdOffset+cdSize+end.length);let at=0;for(const p of all){out.set(p,at);at+=p.length;}return out;}
 window.crmStaffWorkbook=function(users){
  const rows=[['ФИО','Должность','Логин','Пароль','Статус'],...users];
  const sheet=rows.map((row,i)=>'<row r="'+(i+1)+'">'+row.map((v,j)=>'<c r="'+String.fromCharCode(65+j)+(i+1)+'" t="inlineStr"><is><t xml:space="preserve">'+xml(v)+'</t></is></c>').join('')+'</row>').join('');
  return zip([
   ['[Content_Types].xml','<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
   ['_rels/.rels','<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
   ['xl/workbook.xml','<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Сотрудники" sheetId="1" r:id="rId1"/></sheets></workbook>'],
   ['xl/_rels/workbook.xml.rels','<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
   ['xl/worksheets/sheet1.xml','<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="28" customWidth="1"/><col min="2" max="5" width="24" customWidth="1"/></cols><sheetData>'+sheet+'</sheetData></worksheet>']
  ]);
 };
})();
