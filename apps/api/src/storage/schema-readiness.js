'use strict';

const schemaMigrations=require('./schema-migrations');
const tenantSchema=require('./tenant-schema');
const {verifyPostgresAndDatabase,verifyCoreStorage}=require('./schema-audit');

// Read-only aggregate check for startup, /ready, and operator diagnostics.
// The caller owns the transaction so all PostgreSQL catalog/data checks share
// one stable snapshot; this function never runs DDL or repairs a schema.
async function verifyDatabaseReady(client,expectedDatabase,{sharedExistingDatabase=true,deep=false}={}){
 const server=await verifyPostgresAndDatabase(client,expectedDatabase);
 const core=await verifyCoreStorage(client,{deep});
 const relational=await schemaMigrations.verify(client);
 const tenant=await tenantSchema.verifyTenantStructure(client,expectedDatabase,{sharedExistingDatabase});
 return {database:server.database,postgresVersion:server.postgresVersion,core,relationalMigrations:relational,tenant};
}
module.exports={verifyDatabaseReady};
