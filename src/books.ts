/** id | English name | other ways people type it */
const RAW = `GEN|Genesis|gen,ge,gn
EXO|Exodus|ex,exo,exod
LEV|Leviticus|lev,lv
NUM|Numbers|num,nu,nm
DEU|Deuteronomy|deut,deu,dt
JOS|Joshua|josh,jos
JDG|Judges|judg,jdg
RUT|Ruth|rut,ru
1SA|1 Samuel|1 sam,1 sa,1 sm
2SA|2 Samuel|2 sam,2 sa,2 sm
1KI|1 Kings|1 kgs,1 ki,1 king
2KI|2 Kings|2 kgs,2 ki,2 king
1CH|1 Chronicles|1 chron,1 chr,1 ch
2CH|2 Chronicles|2 chron,2 chr,2 ch
EZR|Ezra|ezr
NEH|Nehemiah|neh,ne
EST|Esther|esth,est
JOB|Job|jb
PSA|Psalms|psalm,ps,psa,pss,plasm,pslam
PRO|Proverbs|prov,pro,prv,proverb
ECC|Ecclesiastes|eccl,ecc,ecclesiaste
SNG|Song of Solomon|song,songs,song of songs,sos
ISA|Isaiah|isa,is,isiah,isaih
JER|Jeremiah|jer,je
LAM|Lamentations|lam
EZK|Ezekiel|ezek,ezk,eze
DAN|Daniel|dan,dn
HOS|Hosea|hos
JOL|Joel|jl
AMO|Amos|am
OBA|Obadiah|obad,ob
JON|Jonah|jon
MIC|Micah|mic
NAM|Nahum|nah
HAB|Habakkuk|hab,habakuk
ZEP|Zephaniah|zeph,zep
HAG|Haggai|hag
ZEC|Zechariah|zech,zec
MAL|Malachi|mal
MAT|Matthew|matt,mat,mt,mathew
MRK|Mark|mk,mrk
LUK|Luke|lk,luk
JHN|John|jn,jhn,joh
ACT|Acts|act,ac
ROM|Romans|rom,ro
1CO|1 Corinthians|1 cor,1 co
2CO|2 Corinthians|2 cor,2 co
GAL|Galatians|gal
EPH|Ephesians|eph
PHP|Philippians|phil,php,philipians
COL|Colossians|col
1TH|1 Thessalonians|1 thess,1 thes,1 th
2TH|2 Thessalonians|2 thess,2 thes,2 th
1TI|1 Timothy|1 tim,1 ti
2TI|2 Timothy|2 tim,2 ti
TIT|Titus|tit
PHM|Philemon|philem,phlm,phm
HEB|Hebrews|heb,hebrew
JAS|James|jas,jam
1PE|1 Peter|1 pet,1 pe
2PE|2 Peter|2 pet,2 pe
1JN|1 John|1 jn,1 jo
2JN|2 John|2 jn,2 jo
3JN|3 John|3 jn,3 jo
JUD|Jude|jud
REV|Revelation|rev,re,revelations`;
export const BOOKS = RAW.split("\n").map((l, i) => {
  const [id, name, also] = l.split("|") as [string, string, string];
  return { id, name, also: also.split(","), old: i < 39 };
});
