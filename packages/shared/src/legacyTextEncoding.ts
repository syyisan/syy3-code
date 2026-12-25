export type LegacyTextEncoding = "gb18030" | "euc-kr" | "shift_jis" | "euc-jp";

let commonHangul: ReadonlySet<string> | undefined;
let commonHanzi: ReadonlySet<string> | undefined;
let commonKanji: ReadonlySet<string> | undefined;
let nameKanji: ReadonlySet<string> | undefined;

// Characters a text is likely to use, limited to the byte pairs GB2312 and KS X 1001 share (lead
// 0xB0-0xC8), where the same bytes are a Chinese character in one and a Hangul syllable in the other.
const COMMON_HANZI =
  "丁七三不丑且丘丛东丢两个丰串临丹丽举乃久么乎乏乐乔乘九买乱乳乾了二亏互井交产京亮亲人仁仅仆仇今介仍从仓付代令们件价任份仿企伏伐伙会传伦伯估伴但低何佛你佩佳例供侧侯侵便促俄俊俘保俩俱倍倒候借倾假偏健偶偿傅储催傲儒儿充光克免党入全八公六兰共关兵其具典兼内冈册冒军农冠冬冯冰冲决况冷冻净凉凌减凝几凡凤凭凯出击函刀分切刊划列刘刚创初判利别到券刺刻剂前剑剥剧剪副割力劝办功加劣动努劫励劲劳勃勉勒勤勾包匆化北匙匠匹区千半华卑单卖南博卜卡卢即却卵卷卿厂历厉厚去参叉及反发取变叛叠口古句另叫可号吃各合吉吊名后吕吗君否吧吨含启吵吹呆呈告呢呵呼命和咐咳哀品哈哥哦哩哪哭哼唇唉唤唱啊啦喉喊喘喝喷嘉嘛器囊回困固国圈地场均坏块坚坡垂埃埋城培基堆堡堪塞境墓墙墨壁壳处备复多够大夫夸夹夺奇奈奉奋契奔奖奥女奴奶奸好如妇妈妙妨妮妹妻姆姐姑娘娜婆婚媒嫁孔存孟季孤孩宁安宏官定宝客宫害家容宽宾寂寄密富寒察寸对导封将尔尖尘尝就尺尼尽尿局层居屈届屏履岂岗岛岸峰崇崩嵌川工巧巨差己巴币布帕帝带帮常帽幅幕干平年并幻广庆床库底店庙府庞废度康廉廊建开弃弄弗弟弥弱弹强归当录彩彭彻彼径待很律得德必忌忍忙快念忽怀怒怕怖怜急怪恋恐恒恢恨恩恭恰恶恼悄悔患您悲情惊惑惠惧惨惩惯愁感愤慈慌慕慢慧懂懒戈成戒或截戴户房扁才扑打扔扣扩扭扮扯扰扶批承技把抖抗抚抛抢护报披抱抵抹抽担拆拉拍拒拔拘拜拟拦拨括拳拼拿持挂按挡挤挥挨捏捕换据捷掉排掠接控措描插揭搞搬搭摆摩摸撒撤播操擎擦改攻放故敌敏救教敢敦敬敲斑斗料斤斥断方旁旅旗既日旦旧昂昆昌明昏春晃晋晨普景晴晶暖暗暴曲更曹曼朋服朗朝期木末本朴朵机权杆李材村杜杠来杯杰板极构林枚果枪架柏某染柔柜柠查柯柳柴标栏核根格桂框案档桥梁梅梦检棉棋棵楚楼概模横橙欠次欢欧欺款歉歌此步歧歼残段殿毁母每毒比毕毛毫民气氛求汇汉汗江池汽沉沟没河泉泊法泛泡波泥泪洁洛洞津洪活派流浅测济浑浓浩浪浮海润涵淡混清渐渠渡港渴湖溃溜滑滚满滤滴漂漏漠漫潘潜潮澳激灌火灭灯灰灵炉炮点炼烂烈烦热焦然煤燃爆爬爱爵父爸爹片版牌牛牢牧牵犯狂狐狗狠独狸狼猎猛猜猫率玛玫环玲玻班球理琴瑞璃瓜瓶甘甲电男画畅界留略番疆疗疯疲疾病痕癌登白百的皆皇皮盆监盒盖盗盘盟目盯盲盾眉看眠睛督瞧瞪矛短矮矿码破础确碍碰磁磨礼票祭祸禁福离秋科秒秘秦积称程稿穆究穷空穿窃窗立竞竟竭端笔符第笼等答策筹签简管箭篇篷簿籍米类粉粒粗粮粹精糊紧累繁纠红级纪纯纲纳纷纽练经绑结绕绘给络绝继绩绿缓编缝缠缴缺罗罚罢美群翅翠翰翻老考而耐耕耗耳聊联聚聪肉肌肚肝肠股肤肥肩肯肺胆背胖胞胡胶能脆脉脊脑脚脸腊腐腔腹膀膜臂臣臭航般舰舱船良艰艾节芬花芳苍苗若苦范茨茫茶草荐荒荡荣荷莉莫莱莲获菌菜菲萨落葛葡董蒂蒋蒙蓝蔽薄藏虎虑虫蛋蛮蜂蜜融街衡补表衬袋被裁裂裤裹覆见观规览觉角解触警计订认让记讲论访评词诚话诞该请诺读课调谅谋谨谱谷豆豪貌贝负贡财败货贫购贯贵贷贸费贺贾赋赌赐赔赖赛赤赫赴赶起趁超趋趣跌跑距跟跨跪路践踩躲车轨轮软轰轻较辅辆辈辉辑辞辨辩辱边辽达迁过迈近返还进连迟迪迫迷迹逆递逗逻逼遍道遣避邓那邦邻郎部郭都配酒酬酷采里量金鉴钢钩钮钱铃铭铰铺链锅锋锐错锚锦键锯镜长门闭闯间闷闹阁阔队防阶阿附际陆陈降除陪陵隆隔隶难集雇雕零雷霍露霸青静靛非靠面革韩顶顾顿颁领颇颈频颗额颤风飘飞餐饭饱饿馆馈马驰驱驳驾骂骑骗骨高鬼魂魔鲁鲍鸟鸡鸣鸿鹏鹿麦麻黄黎黑默鼓鼻齐齿龄龙";
const COMMON_HANGUL =
  "가각간갈감갑값강갖같개객갱거건걷걸검것게겠겨격겪견결겼경곁계고곧골곳공과관괄광괜교구국군굴굵권귀규균그극근글금급기긴길김깁깅깊까깔깜깨꺼껐께꼭꼴꾸꿀꿈뀌뀐뀔뀝끄끊끌끔끝나낙난날남납났낭낮내낸낼냄냅냈너널넓넘넣네넥넷녁년념녕노녹논놀농높놓뇌누눈눌뉴느는늘능니닌님닙닝다단닫달담답당닿대댓더덕던덜덮데덴델도독돈돌돕동되된될됨됩두둘둡뒤듈드득든듣들듦듬듭듯등디딧딩따딸땅때떠떤떻또똑뛰뛴뛸뜀뜁뜨뜻띄라락란랄람랍랑래랙랜램랩랫략량러런럴럼럽렇레렉렌렛려력련렬렴렵렸령례로록론롤롬롭롱뢰료룡루룬룰룹류률륨르른를름릅리릭린릴림립릿링마막만많말맛망맞맡매맨맹머먹먼멀멈멋메멘며면명몇모목몰몸못묘무묶문묻물뭇뮤뮬므미민밀밋밍및밑바박밖반받발밝밤밥방배백버번벌범법벗베벤벨벽변별병보복본볼봄봅봇봉부북분불붙뷰브블비빈빌빛빠빨빼뺀뺍뻐뽑뿐쁘사삭산살삼상새색샌샘생샷섀서석선설섬섯성세섹센셀셈셋셔션셨셸소속손솔솟송쇠쇼수숙순술숨숫쉬쉼쉽슈스슨슬습승시식신실싫심싱싶싸싹쌍쌓써썼쓰쓴쓸씁씨씩씬아악안앉않알암압았앙앞애액앨앱야약얇양어억언얻얼엄업없엇었에엔엘여역연열엶엽였영옆예오옥온올옮옴옵와완왔왕왜외왼요욕용우운울움웃워원월웠웨웹위유육윤율융으은을음응의이익인일읽잃임입있잊자작잔잘잠잡장재저적전절점접정제젝젠져졌조족존좁종좋좌죄주죽준줄줌줍중줘쥐즈즉즐즘증지직진질짐집징짚짜짝짧째쪼쪽찍차착찬찮찰참찼창찾채책챌챙처척천철첨첩첫청체쳇쳐초촉촌총최추축출춤춥충춰췄췌취츠측층치칙친칠침칩칭카칵캐캔캘캡커컨컬컴케켓켜켠켤켬켰코콘콜쿄쿠쿼퀘퀴큐크큰클큼큽키킬킵킹타탁탄탈탐탑태택탬탭터턴털테텍텐템토톡톤톱통퇴투툴튀튜트특튼틀티틱틸팀팁팅파판팔팝패팩팬퍼페펴편펼평포폭폰폴폼표푸푼풀품풍퓨프픈플피픽핀필핑하학한할함합핫항해핵핸햇했행향허헌험헤혀혁현혈협혔형혜호혼홀홈홍화확환활황회획횟효후훅훈훌훨휘휴흐흑흔흘흡흥희흰히힌힐힘힙";

// The kanji Japanese schools teach first (kyōiku kanji), then ones common in names, business and software.
const COMMON_KANJI =
  "一右雨円王音下火花貝学気九休玉金空月犬見五口校左三山子四糸字耳七車手十出女小上森人水正生青夕石赤千川先早草足村大男竹中虫町天田土二日入年白八百文木本名目立力林六引羽雲園遠何科夏家歌画回会海絵外角楽活間丸岩顔汽記帰弓牛魚京強教近兄形計元言原戸古午後語工公広交光考行高黄合谷国黒今才細作算止市矢姉思紙寺自時室社弱首秋週春書少場色食心新親図数西声星晴切雪船線前組走多太体台地池知茶昼長鳥朝直通弟店点電刀冬当東答頭同道読内南肉馬売買麦半番父風分聞米歩母方北毎妹万明鳴毛門夜野友用曜来里理話悪安暗医委意育員院飲運泳駅央横屋温化荷界開階寒感漢館岸起期客究急級宮球去橋業曲局銀区苦具君係軽血決研県庫湖向幸港号根祭皿仕死使始指歯詩次事持式実写者主守取酒受州拾終習集住重宿所暑助昭消商章勝乗植申身神真深進世整昔全相送想息速族他打対待代第題炭短談着注柱丁帳調追定庭笛鉄転都度投豆島湯登等動童農波配倍箱畑発反坂板皮悲美鼻筆氷表秒病品負部服福物平返勉放味命面問役薬由油有遊予羊洋葉陽様落流旅両緑礼列練路和愛案以衣位茨印英栄媛塩岡億加果貨課芽賀改械害街各覚潟完官管関観願岐希季旗器機議求泣給挙漁共協鏡競極熊訓軍郡群径景芸欠結建健験固功好香候康佐差菜最埼材崎昨札刷察参産散残氏司試児治滋辞鹿失借種周祝順初松笑唱焼照城縄臣信井成省清静席積折節説浅戦選然争倉巣束側続卒孫帯隊達単置仲沖兆低底的典伝徒努灯働特徳栃奈梨熱念敗梅博阪飯飛必票標不夫付府阜富副兵別辺変便包法望牧末満未民無約勇要養浴利陸良料量輪類令冷例連老労録圧囲移因永営衛易益液演応往桜可仮価河過快解格確額刊幹慣眼紀基寄規喜技義逆久旧救居許境均禁句型経潔件険検限現減故個護効厚耕航鉱構興講告混査再災妻採際在財罪殺雑酸賛士支史志枝師資飼示似識質舎謝授修述術準序招証象賞条状常情織職制性政勢精製税責績接設絶祖素総造像増則測属率損貸態団断築貯張停提程適統堂銅導得毒独任燃能破犯判版比肥非費備評貧布婦武復複仏粉編弁保墓報豊防貿暴脈務夢迷綿輸余容略留領歴胃異遺域宇映延沿恩我灰拡革閣割株干巻看簡危机揮貴疑吸供胸郷勤筋系敬警劇激穴券絹権憲源厳己呼誤后孝皇紅降鋼刻穀骨困砂座済裁策冊蚕至私姿視詞誌磁射捨尺若樹収宗就衆従縦縮熟純処署諸除承将傷障蒸針仁垂推寸盛聖誠舌宣専泉洗染銭善奏窓創装層操蔵臓存尊退宅担探誕段暖値宙忠著庁頂腸潮賃痛敵展討党糖届難乳認納脳派拝背肺俳班晩否批秘俵腹奮並陛閉片補暮宝訪亡忘棒枚幕密盟模訳郵優預幼欲翌乱卵覧裏律臨朗論丈与丘亀了互亜介企伊依僚凍到削剰占即却卸及双含哉塗塚壊契奥奨寿履岳峠巡幅彦彩彰影御循徴恵慮戻払扱把抜択押抽拒拠括振挿掛控掲描換握携摘撮敦斉斎斜施既昇普更替杉杯析枠柴栓栗桁梱棄概榊榎橘欄沢沼況浜浩涼淳添渋渡滅滞獲環監瞬称稿符笹箇範籍索絞絡継維網緊緒締縁繰罰翻翼聡聴肢致般荻菅菱萩蒲藤触訂診詰詳誉誰請謄譜譲販貼購超越跡軌較載込透途遅違避郎釈釣鍋鎌閲隅隆隔隠雅離需靖響項須頻頼駐齢";
// Kanji of names. Traditional Chinese uses many too, so they are no evidence of Japanese, nor against it.
const NAME_KANJI =
  "鈴吉智也嵐辻樋堀稲尾荒篠菊翔輔拓哲亮雄裕慎悠蓮湊颯咲葵凛莉紗舞麻瞳遥萌沙綾尋茜楓杏桃佳俊圭潤剛茂弘稔瑞穂梓柚琴琢磨匠駿諒祐晃蒼朔宏之乃嘉敏伸秀寛凌渉隼斗駆怜玲瑠璃那菫桂槙柳椿藍紫虎龍竜彬泰毅猛勲薫馨忍恒庄允丹播讃瀬渕淵窪堤畠峰嶺湧芝芦葦鷹鷲鶴鴨鳩蛭鯨鮎釜釘錦鎮隈雫霞靱鞍舘筑箕簗粕絢綺緋翠耀胡脇膳臼艶芥芳芙苅苑茅茉荏荘蒔蓑蓬蕨薗蘭蛯蝦袴裟豪貞赳辰邑邦郁采鈍鉢銚鋒雁雛飾餅饗馳駒騨魁麓麿黎伽佑侑俣倭倖倫偲傑儀兎其冴凪凰刈劉勅勘匡卯吾呂哀唄喬噌圃坪垣垰埴堰塙墨壱壮奄姫娃嬉孟宍宥寅寵尚尭岬岱峻峯嵩嵯嶽巌巳巴巽帆幌庵庸廉廣弥彗彪徹恢恰惇惟惣慧慶憧戒扇抄拳挺捷掘斐斑於旦旭旺昂昌昏昴晏晋晟晨暁暉暢曙曽朋朽杖杜杭杵枇枕柊柏柑柾栞栖桐桑桔桶梢梶梧梯棟棲椋椎椛楊楠楯楢榛槍槌樫樺橿檀櫂櫛欣欽殿毬汀汐汰沓洲洵洸浄浦涌淀淡渓渚渥湘溝滉滝漣澄澪瀧瀞灘灸烏烈焚煌熙燦燎燿爽牟牡犀狛狩狭猪猿獅玄玖珂珈珊珠琉琥琳瑚瑛瑶瑳甚甥畔畿疋皐皓盃眉眞矩砥硯碧磐磯祇祢祥禄禅禎稀稜穣窯竣竪笙筈筏箔箸篤簾粟紋紘紬絃絆綜綸緯罫肇胤脩臥舜舟艇苔苺茄茸菖菩菰萄葛葡董葺蒋蒙蓉蔦蔭蕉蕎蕗薩薪藁蘇蛍蜜蝉蝶螺衿袖裡襟詢詮誓諏諭謙豹貫賑赫輿轟迦迪逗逢遙遼邸酉醇醍醐錆錐錘鍬鏑鐘閏阿陀雀霜鞠韻頌飴駕駈魯鯉鯛鯵鰐鰭鱒鱗鴻鵜鵬鷺麒麟黛鼎";

const isKana = (code: number) => code >= 0x3041 && code <= 0x30ff;
const isIdeographOrPrivate = (code: number) =>
  (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xe000 && code <= 0xfaff);

/** Reads bytes in one Japanese encoding, counting the characters Japanese text uses and the ones it hardly does. */
function japaneseReading(encoding: "shift_jis" | "euc-jp") {
  const kanjiSet = (commonKanji ??= new Set(COMMON_KANJI));
  const nameSet = (nameKanji ??= new Set(NAME_KANJI));
  let decoder = (() => {
    try {
      return new TextDecoder(encoding, { fatal: true });
    } catch {
      return null;
    }
  })();
  const reading = { valid: decoder !== null, kana: 0, common: 0, rare: 0 };
  return {
    reading,
    push(bytes: Uint8Array) {
      if (!decoder) return;
      let text;
      try {
        text = decoder.decode(bytes, { stream: true });
      } catch {
        decoder = null;
        reading.valid = false;
        return;
      }
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code < 0x80) continue;
        if (isKana(code)) reading.kana++;
        else if (kanjiSet.has(text[index]!)) reading.common++;
        // Half-width kana says nothing: most Chinese and Korean bytes read as that in Shift_JIS.
        else if (isIdeographOrPrivate(code) && !nameSet.has(text[index]!)) reading.rare++;
      }
    },
  };
}

// Nearly every CP949 (the `euc-kr` label) byte pair is also valid GB18030, so a decode that succeeds
// says nothing. The bytes are Korean only when they read as more ordinary Korean than Chinese;
// a tie, or a runtime without the Korean decoder, keeps GB18030.
export function createLegacyTextEncodingDetector() {
  const hangulSet = (commonHangul ??= new Set(COMMON_HANGUL));
  const hanziSet = (commonHanzi ??= new Set(COMMON_HANZI));
  const chinese = new TextDecoder("gb18030");
  let korean = (() => {
    try {
      return new TextDecoder("euc-kr", { fatal: true });
    } catch {
      return null;
    }
  })();
  const shiftJis = japaneseReading("shift_jis");
  const eucJp = japaneseReading("euc-jp");
  let hangul = 0;
  let hanja = 0;
  let hanzi = 0;
  // Byte pairs on the leads COMMON_HANZI and COMMON_HANGUL cover.
  let shared = 0;
  let lead = 0;
  // Mostly right, as names and terms use kanji past the list.
  const isJapanese = (
    { valid, kana, common, rare }: typeof eucJp.reading,
    least: number,
    ratio = 9,
  ) => valid && kana + common >= least && kana + common >= rare * ratio;
  return {
    push(bytes: Uint8Array) {
      shiftJis.push(bytes);
      eucJp.push(bytes);
      if (eucJp.reading.valid)
        for (const byte of bytes) {
          if (lead >= 0xb0 && lead <= 0xc8) shared++;
          lead = lead === 0 && byte >= 0x80 ? byte : 0;
        }
      let text = "";
      try {
        text = korean?.decode(bytes, { stream: true }) ?? "";
      } catch {
        korean = null;
      }
      if (!korean && !eucJp.reading.valid) return;
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code < 0x80) continue;
        if (hangulSet.has(text[index]!)) hangul++;
        // Hanja, which Korean text rarely holds and most Chinese text decodes to.
        else if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) hanja++;
      }
      for (const char of chinese.decode(bytes, { stream: true })) {
        if (char.charCodeAt(0) >= 0x80 && hanziSet.has(char)) hanzi++;
      }
    },
    encoding(): LegacyTextEncoding {
      // Shift_JIS puts kana and common kanji on lead bytes that Chinese and Korean leave to rare characters.
      if (isJapanese(shiftJis.reading, 2) || isJapanese(shiftJis.reading, 40, 4))
        return "shift_jis";
      // EUC-JP shares its lead bytes with both, so without kana it must also read as uncommon Chinese and Korean.
      const { kana, common, rare } = eucJp.reading;
      if (
        isJapanese(eucJp.reading, kana > 1 ? 2 : 4) &&
        // GB18030 holds the same kana on the same bytes, so only the kanji tell the two apart.
        (kana > 1 ? common > 1 && common >= rare * 4 : shared - hanzi > 1 && shared - hangul > 1)
      )
        return "euc-jp";
      return korean && hangul > 1 && hangul > hanja + hanzi ? "euc-kr" : "gb18030";
    },
  };
}
