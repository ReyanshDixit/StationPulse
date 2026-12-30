import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { CONFIG } from '../config.js';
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

function setCookie(res,token,maxAge){res.setHeader('Set-Cookie',`${COOKIE}=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`);}

export function createOrganizationAuth({file,publicDir=CONFIG.PUBLIC_DIR,now=()=>performance.now(),logger=()=>{}}={}){
  const accounts=loadAccounts(file,publicDir);
  const sessions=new Map();
  const dummySalt=randomBytes(16),dummyHash=randomBytes(64);
  const attempts=[];
  let active=0;
  const report=(event)=>{try{logger(JSON.stringify({event}));}catch{}};
  function prune(){const time=now();for(const [key,value] of sessions)if(value.expiresAt<=time)sessions.delete(key);while(attempts.length&&attempts[0]+AUTH_LIMITS.loginWindowMs<=time)attempts.shift();}
  function identify(req){prune();const token=cookieToken(req);return token?sessions.get(digest(token))?.user??null:null;}
  function session(req){const user=identify(req);return {mode:'organization',authenticated:Boolean(user),user};}
  function logout(req,res){const token=cookieToken(req);if(token)sessions.delete(digest(token));setCookie(res,'',0);report('organization_logout');return {mode:'organization',authenticated:false,user:null};}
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
    if(prior)sessions.delete(digest(prior));
    if(sessions.size>=AUTH_LIMITS.sessions)throw createHttpError(503,'AUTH_SESSION_CAPACITY');
    const token=randomBytes(32).toString('hex');
    sessions.set(digest(token),{user:account.user,expiresAt:now()+AUTH_LIMITS.sessionTtlMs});
    setCookie(res,token,AUTH_LIMITS.sessionTtlMs/1000);
    report('organization_login_success');
    return {mode:'organization',authenticated:true,user:account.user};
  }
  return Object.freeze({identify,session,login,logout,verifyPublicRoot:root=>assertOutsidePublicPath(file,root,'Organization account file'),isTechnician:username=>accounts.get(username)?.user.role==='technician',hasAccount:(username,role)=>accounts.has(username)&&(role===undefined||accounts.get(username).user.role===role),snapshot:()=>{prune();return Object.freeze({sessions:sessions.size,activeKdf:active,attempts:attempts.length});}});
}
