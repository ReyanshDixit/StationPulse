import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { CONFIG, isDeployedMode } from '../config.js';
import { assertOutsidePublicPath } from '../shared/local-path-policy.js';
import { createHttpError } from '../services/station-service.js';

const derive = promisify(scrypt);
export const USERNAME_PATTERN = /^[a-z][a-z0-9._-]{1,63}$/;
export const ORGANIZATION_ROLES = Object.freeze(['ops','partner','technician','driver']);
export const AUTH_LIMITS = Object.freeze({ accounts:64, accountFileBytes:32768, passwordBytes:128, sessions:128, sessionTtlMs:8*60*60*1000, loginWindowMs:60000, loginAttempts:10, activeKdf:2 });
const KDF_OPTIONS = Object.freeze({N:16384,r:8,p:1,maxmem:64*1024*1024});
const COOKIE = 'stationpulse_session';
const validToken = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const exactKeys = (value,keys) => Boolean(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key)));
const invalidFile = () => new Error('Invalid organization account file. Provision a private account file outside the public directory.');

function loadAccounts(file, publicDir) {
  let fd;
  try {
    if(typeof file!=='string'||!file.trim())throw invalidFile();
    assertOutsidePublicPath(file,publicDir,'Organization account file');
    const filePath=path.resolve(file), before=fs.lstatSync(filePath);
    if(!before.isFile()||before.nlink!==1||before.size>AUTH_LIMITS.accountFileBytes)throw invalidFile();
    const canonical=fs.realpathSync(filePath), publicRoot=fs.realpathSync(publicDir);
    if(canonical===publicRoot||canonical.startsWith(publicRoot+path.sep))throw invalidFile();
    fd=fs.openSync(filePath,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.nlink!==1||stat.dev!==before.dev||stat.ino!==before.ino||stat.size>AUTH_LIMITS.accountFileBytes||fs.realpathSync(filePath)!==canonical)throw invalidFile();
    if(typeof process.getuid==='function'&&(stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600))throw invalidFile();
    const bytes=Buffer.alloc(AUTH_LIMITS.accountFileBytes+1);
    let count=0;
    while(count<bytes.length){const read=fs.readSync(fd,bytes,count,bytes.length-count,null);if(!read)break;count+=read;}
    if(count>AUTH_LIMITS.accountFileBytes)throw invalidFile();
    const parsed=JSON.parse(bytes.subarray(0,count).toString('utf8'));
    if(!exactKeys(parsed,['version','accounts'])||parsed.version!==1||!Array.isArray(parsed.accounts)||parsed.accounts.length<1||parsed.accounts.length>AUTH_LIMITS.accounts)throw invalidFile();
    const accounts=new Map();
    for(const item of parsed.accounts){
      if(!exactKeys(item,['username','role','salt','password_hash'])||typeof item.username!=='string'||!USERNAME_PATTERN.test(item.username)||!ORGANIZATION_ROLES.includes(item.role)||typeof item.salt!=='string'||!/^[a-fA-F0-9]{32}$/.test(item.salt)||typeof item.password_hash!=='string'||!/^[a-fA-F0-9]{128}$/.test(item.password_hash)||accounts.has(item.username))throw invalidFile();
      accounts.set(item.username,Object.freeze({user:Object.freeze({username:item.username,role:item.role}),salt:Buffer.from(item.salt,'hex'),hash:Buffer.from(item.password_hash,'hex')}));
    }
    if(![...accounts.values()].some(item=>item.user.role==='ops'))throw invalidFile();
    return accounts;
  }catch{throw invalidFile();}
  finally{if(fd!==undefined)fs.closeSync(fd);}
}

function cookieToken(req){
  const header=req.headers.cookie;
  if(typeof header!=='string'||header.length>8192)return null;
  const parts=header.split(';').map(value=>value.trim()).filter(value=>value.startsWith(COOKIE+'='));
  if(parts.length!==1)return null;
  const token=parts[0].slice(COOKIE.length+1);
  return validToken.test(token)?token:null;
}

function setCookie(res,token,maxAge){res.setHeader('Set-Cookie',`${COOKIE}=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isDeployedMode()?'; Secure':''}`);}

export function createOrganizationAuth({file,publicDir=CONFIG.PUBLIC_DIR,now=()=>performance.now(),logger=()=>{}}={}){
  const accounts=loadAccounts(file,publicDir);
  const sessions=new Map();
  let sessionDb=null;
  const store={
    get(key){ if(sessionDb){ const row=sessionDb.prepare('SELECT username,role,expires_at_ms FROM sessions WHERE token_digest=?').get(key); return row?{user:Object.freeze({username:row.username,role:row.role}),expiresAt:row.expires_at_ms}:null; } return sessions.get(key)??null; },
    set(key,value){ if(sessionDb){ sessionDb.prepare('INSERT OR REPLACE INTO sessions(token_digest,username,role,expires_at_ms) VALUES (?,?,?,?)').run(key,value.user.username,value.user.role,Math.round(value.expiresAt)); } else sessions.set(key,value); },
    delete(key){ if(sessionDb) sessionDb.prepare('DELETE FROM sessions WHERE token_digest=?').run(key); else sessions.delete(key); },
    size(){ return sessionDb?sessionDb.prepare('SELECT count(*) n FROM sessions').get().n:sessions.size; },
    prune(time){ if(sessionDb) sessionDb.prepare('DELETE FROM sessions WHERE expires_at_ms<=?').run(Math.round(time)); else for(const [key,value] of sessions)if(value.expiresAt<=time)sessions.delete(key); },
  };
  const dummySalt=randomBytes(16),dummyHash=randomBytes(64);
  const attempts=[];
  let active=0;
  const report=(event)=>{try{logger(JSON.stringify({event}));}catch{}};
  function prune(){const time=now();store.prune(sessionDb?Date.now():time);while(attempts.length&&attempts[0]+AUTH_LIMITS.loginWindowMs<=time)attempts.shift();}
  function identify(req){prune();const token=cookieToken(req);if(!token)return null;const entry=store.get(digest(token));if(!entry)return null;if(entry.expiresAt<=(sessionDb?Date.now():now())){store.delete(digest(token));return null;}const account=accounts.get(entry.user.username);if(!account||account.user.role!==entry.user.role){store.delete(digest(token));return null;}return account.user;}
  function session(req){const user=identify(req);return {mode:'organization',authenticated:Boolean(user),user};}
  function logout(req,res){const token=cookieToken(req);if(token)store.delete(digest(token));setCookie(res,'',0);report('organization_logout');return {mode:'organization',authenticated:false,user:null};}
  async function login(req,res,body){
    if(!exactKeys(body,['username','password'])||typeof body.username!=='string'||typeof body.password!=='string'||Buffer.byteLength(body.username)>64||!body.password||Buffer.byteLength(body.password)>AUTH_LIMITS.passwordBytes)throw createHttpError(400,'VALIDATION_ERROR');
    prune();
    if(attempts.length>=AUTH_LIMITS.loginAttempts||active>=AUTH_LIMITS.activeKdf){res.setHeader('Retry-After',String(attempts.length>=AUTH_LIMITS.loginAttempts?60:1));throw createHttpError(429,'AUTH_RATE_LIMITED');}
    attempts.push(now());active++;
    const account=USERNAME_PATTERN.test(body.username)&&body.password.length>=15?accounts.get(body.username):undefined;
    let hash;
    try{hash=await derive(body.password,account?.salt??dummySalt,64,KDF_OPTIONS);}
    finally{active--;}
    const matches=timingSafeEqual(hash,account?.hash??dummyHash);hash.fill(0);
    if(!account||!matches){report('organization_login_denied');throw createHttpError(401,'AUTH_INVALID_CREDENTIALS');}
    if(res.destroyed||res.writableEnded)throw createHttpError(400,'BODY_INCOMPLETE');
    prune();
    const prior=cookieToken(req);
    if(prior)store.delete(digest(prior));
    if(store.size()>=AUTH_LIMITS.sessions)throw createHttpError(503,'AUTH_SESSION_CAPACITY');
    const token=randomBytes(32).toString('hex');
    store.set(digest(token),{user:account.user,expiresAt:(sessionDb?Date.now():now())+AUTH_LIMITS.sessionTtlMs});
    setCookie(res,token,AUTH_LIMITS.sessionTtlMs/1000);
    report('organization_login_success');
    return {mode:'organization',authenticated:true,user:account.user};
  }
  function issueSession(req,res,user){
    const account=accounts.get(user.username);
    if(!account||account.user.role!==user.role)throw createHttpError(403,'AUTH_NOT_PROVISIONED');
    prune();
    const prior=cookieToken(req);
    if(prior)store.delete(digest(prior));
    if(store.size()>=AUTH_LIMITS.sessions)throw createHttpError(503,'AUTH_SESSION_CAPACITY');
    const token=randomBytes(32).toString('hex');
    store.set(digest(token),{user:account.user,expiresAt:(sessionDb?Date.now():now())+AUTH_LIMITS.sessionTtlMs});
    setCookie(res,token,AUTH_LIMITS.sessionTtlMs/1000);
    report('organization_oidc_login_success');
    return {mode:'organization',authenticated:true,user:account.user};
  }
  return Object.freeze({identify,session,login,logout,issueSession,verifyPublicRoot:root=>assertOutsidePublicPath(file,root,'Organization account file'),isTechnician:username=>accounts.get(username)?.user.role==='technician',hasAccount:(username,role)=>accounts.has(username)&&(role===undefined||accounts.get(username).user.role===role),snapshot:()=>{prune();return Object.freeze({sessions:store.size(),activeKdf:active,attempts:attempts.length});},attachSessionFile:file=>{sessionDb=new DatabaseSync(file);try{fs.chmodSync(file,0o600);}catch{}sessionDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS sessions (token_digest TEXT PRIMARY KEY, username TEXT NOT NULL, role TEXT NOT NULL, expires_at_ms INTEGER NOT NULL);');store.prune(Date.now());},closeSessions:()=>{if(sessionDb){try{sessionDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');}catch{}sessionDb.close();sessionDb=null;}}});
}
