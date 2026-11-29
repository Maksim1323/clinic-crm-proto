'use strict';
const yauzl=require('yauzl');
const ExcelJS=require('exceljs');
// Validate archive and read every member with bounded decompression before ExcelJS sees it.
async function validateZip(buffer){
 await new Promise((resolve,reject)=>yauzl.fromBuffer(buffer,{lazyEntries:true,validateEntrySizes:true},(error,zip)=>{
  if(error)return reject(error);let count=0,total=0,done=false;const bad=()=>{if(!done){done=true;zip.close();reject(Error('invalid_workbook'));}};
  zip.on('error',bad);zip.on('end',()=>{if(!done){done=true;resolve();}});
  zip.on('entry',entry=>{if(++count>150||entry.uncompressedSize>4*1024*1024||(total+=entry.uncompressedSize)>8*1024*1024||entry.fileName.includes('..')||entry.fileName.startsWith('/')||![0,8].includes(entry.compressionMethod))return bad();if(/\/$/.test(entry.fileName))return zip.readEntry();zip.openReadStream(entry,(err,stream)=>{if(err)return bad();let size=0;stream.on('error',bad);stream.on('data',chunk=>{size+=chunk.length;if(size>entry.uncompressedSize||size>4*1024*1024){stream.destroy();bad();}});stream.on('end',()=>{if(!done)zip.readEntry();});});});zip.readEntry();
 }));
}
async function readRows(data){
 if(typeof data!=='string'||data.length>350000||!/^[A-Za-z0-9+/]*={0,2}$/.test(data))throw Error('invalid_workbook');
 const bytes=Buffer.from(data,'base64');if(!bytes.length||bytes.length>256*1024)throw Error('invalid_workbook');await validateZip(bytes);
 const book=new ExcelJS.Workbook();await book.xlsx.load(bytes);const sheet=book.worksheets[0];if(!sheet||sheet.rowCount>501)throw Error('invalid_workbook');
 const string=cell=>typeof cell.value==='string'?cell.value:'';const headers=sheet.getRow(1);let login=0,password=0;for(let i=1;i<=Math.min(headers.cellCount,30);i++){const value=string(headers.getCell(i)).trim().toLowerCase();if(value==='логин')login=i;if(value==='пароль')password=i;}if(!login||!password)throw Error('invalid_workbook');
 const rows=[];for(let n=2;n<=sheet.rowCount;n++){const row=sheet.getRow(n),l=string(row.getCell(login)).trim(),p=string(row.getCell(password));if(!l&&!p)continue;if(l.length>40||Buffer.byteLength(p)>512||!l||!p)continue;rows.push({login:l,password:p});}return rows;
}
module.exports={readRows};
