'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
test('XLSX содержит строки, а не формулы, и экранирует ФИО',()=>{
 const ctx={window:{},Uint8Array,DataView};vm.runInNewContext(fs.readFileSync('apps/web/js/staff-xlsx.js','utf8'),ctx);const data=Buffer.from(ctx.window.crmStaffWorkbook([['=ОПАСНО & <тест>','Администратор','staff_123','abcd1234','Активен']]));
 let off=0,files={};while(data.readUInt32LE(off)===0x04034b50){const size=data.readUInt32LE(off+18),nl=data.readUInt16LE(off+26),extra=data.readUInt16LE(off+28),name=data.subarray(off+30,off+30+nl).toString(),start=off+30+nl+extra;files[name]=data.subarray(start,start+size).toString('utf8');off=start+size;}
 assert.equal(Object.keys(files).length,5);assert.match(files['xl/worksheets/sheet1.xml'],/t="inlineStr"/);assert.match(files['xl/worksheets/sheet1.xml'],/=ОПАСНО &amp; &lt;тест&gt;/);assert.doesNotMatch(files['xl/worksheets/sheet1.xml'],/<f>/);assert.match(files['xl/workbook.xml'],/Сотрудники/);
});
