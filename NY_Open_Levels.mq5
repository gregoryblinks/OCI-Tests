// NY Open Levels | MetaTrader 5 chart indicator
// All times are broker chart times. No orders, DLLs or network requests.
#property copyright "NY Open Levels"
#property version "1.00"
#property description "Previous D1, W1 and MN1 extremes plus overnight and premarket levels."
#property description "Clock inputs use MT5 server time. Set the cash open to match your chart."
#property indicator_chart_window
#property indicator_buffers 1
#property indicator_plots 1
#property indicator_type1 DRAW_NONE
#property indicator_label1 "NY Open Levels"

input group "Chart clock and history"
input string NYOpen="16:30";              // NY cash open (server HH:MM)
input int PremarketMinutes=90;            // Minutes immediately before the open
input string OvernightStart="01:00";     // Overnight start (same server date)
input string Cutoff="18:00";              // End time for daily, Friday and month-end lines
input int SessionsToShow=1;               // D1 sessions including current (1 to 20)
input string MonthEndOverride="";         // Optional last trading date YYYY.MM.DD

input group "Labels and opening window"
input bool MergeIdentical=true;           // Merge exact prices only (zero tolerance)
input bool ShowPrices=true;               // Add price to each label
input int LabelSize=10;                   // Label size in points
input bool MarkOpen=true;                 // Vertical line at the cash open
input color OpenColor=C'119,139,164';
input bool ShadeWindow=false;             // Shade from open to cutoff
input color WindowColor=C'25,37,52';

input group "Previous day | YDH / YDL"
input bool ShowDay=true;
input color DayColor=C'255,193,78';
input ENUM_LINE_STYLE DayStyle=STYLE_SOLID;
input int DayWidth=1;

input group "Overnight | ONH / ONL"
input bool ShowOvernight=true;
input color OvernightColor=C'95,183,255';
input ENUM_LINE_STYLE OvernightStyle=STYLE_DASH;
input int OvernightWidth=1;

input group "Premarket | PMH / PML"
input bool ShowPremarket=true;
input color PremarketColor=C'198,211,228';
input ENUM_LINE_STYLE PremarketStyle=STYLE_DOT;
input int PremarketWidth=1;

input group "Previous week | PWH / PWL"
input bool ShowWeek=true;
input color WeekColor=C'179,137,255';
input ENUM_LINE_STYLE WeekStyle=STYLE_SOLID;
input int WeekWidth=2;

input group "Previous month | PMoH / PMoL"
input bool ShowMonth=false;
input color MonthColor=C'247,121,176';
input ENUM_LINE_STYLE MonthStyle=STYLE_SOLID;
input int MonthWidth=2;

// BEGIN TESTABLE
struct Extremes
{
   double high,low;
   datetime highAt,lowAt;
};

struct Level
{
   string label;
   double price;
   datetime begin,end;
   int tier;
};

Level levels[256];
int used=0;

int ParseClock(const string value)
{
   if(StringLen(value)!=5 || StringGetCharacter(value,2)!=58) return -1;
   int n=0;
   for(int i=0;i<5;i++)
   {
      if(i==2) continue;
      int d=(int)StringGetCharacter(value,i)-48;
      if(d<0 || d>9) return -1;
      n=n*10+d;
   }
   if(n/100>=24 || n%100>=60) return -1;
   return (n/100)*60+n%100;
}

datetime Midnight(const datetime value)
{
   return (datetime)((long)value/86400*86400);
}

datetime FridayOfWeek(const datetime day)
{
   MqlDateTime d;
   TimeToStruct(day,d);
   // Sunday is the start of the next futures trading week.
   return Midnight(day)+(5-d.day_of_week)*86400;
}

datetime MonthEnd(const datetime day)
{
   MqlDateTime d;
   TimeToStruct(Midnight(day),d);
   d.day=1;
   d.mon++;
   if(d.mon>12) { d.mon=1; d.year++; }
   datetime last=StructToTime(d)-86400;
   TimeToStruct(last,d);
   if(d.day_of_week==6) last-=86400;
   if(d.day_of_week==0) last-=2*86400;
   return last;
}

bool ScanRange(const MqlRates &bars[],const int count,const datetime from,
               const datetime until,Extremes &out)
{
   bool found=false;
   for(int i=0;i<count;i++)
   {
      datetime t=bars[i].time;
      if(t<from) continue;
      if(t>=until) break;
      // CopyRates is oldest first. Strict comparisons retain the earliest touch.
      if(!found || bars[i].high>out.high) { out.high=bars[i].high; out.highAt=t; }
      if(!found || bars[i].low<out.low)   { out.low=bars[i].low;   out.lowAt=t;  }
      found=true;
   }
   return found;
}

bool SamePrice(const double a,const double b)
{
   return NormalizeDouble(a,_Digits)==NormalizeDouble(b,_Digits);
}

void AddLevel(const string label,const double price,const datetime begin,
              const datetime end,const int tier)
{
   if(begin>=end || begin<=0 || used>=256) return;
   if(MergeIdentical)
   {
      for(int i=0;i<used;i++)
      {
         if(!SamePrice(levels[i].price,price)) continue;
         if(end<levels[i].begin || begin>levels[i].end) continue;
         if(begin<levels[i].begin) levels[i].begin=begin;
         if(end>levels[i].end) levels[i].end=end;
         if(tier>levels[i].tier) levels[i].tier=tier;
         if(StringFind(" / "+levels[i].label+" / "," / "+label+" / ")<0)
            levels[i].label+=" / "+label;
         return;
      }
   }
   levels[used].label=label;
   levels[used].price=price;
   levels[used].begin=begin;
   levels[used].end=end;
   levels[used].tier=tier;
   used++;
}
// END TESTABLE

enum LevelKind { KIND_PM, KIND_ON, KIND_DAY, KIND_WEEK, KIND_MONTH };
struct Stroke
{
   color ink;
   ENUM_LINE_STYLE pattern;
   int width;
};
Stroke pens[5];

struct RangeCache
{
   datetime first,limit;
   Extremes band;
};
RangeCache cache[62]; // month, week, then D1 / overnight / premarket per session
datetime days[20];
int dayCount=0;
int openMinute,nightMinute,cutMinute;
datetime manualEnd=0;
double emptyBuffer[];
string prefix="";
bool pending=false,coarse=false,ready=false;
ulong retryAt=0,refreshAt=0;
long lastQuote=0;
int oldLines=0,oldDays=0,oldLabels=0;
string note="";

void SetPen(const int key,const color ink,const ENUM_LINE_STYLE pattern,const int width)
{
   pens[key].ink=ink;
   pens[key].pattern=pattern;
   pens[key].width=width;
}

void ClearCache()
{
   for(int i=0;i<ArraySize(cache);i++) cache[i].first=0;
}

// Date-bounded CopyRates includes BOTH arguments. The right edge of our
// window is exclusive, so always request one second less than the limit.
bool ReadBand(const ENUM_TIMEFRAMES tf,const datetime first,const datetime limit,Extremes &band)
{
   if(first>=limit) return false;
   MqlRates bars[];
   datetime last=limit-1;
   int count=CopyRates(_Symbol,tf,first,last,bars);
   if(count<=0 || !SeriesInfoInteger(_Symbol,tf,SERIES_SYNCHRONIZED)) return false;
   // Refuse the tail of a truncated series as though it were a full range.
   datetime oldest=(datetime)SeriesInfoInteger(_Symbol,tf,SERIES_FIRSTDATE);
   if(oldest>first && bars[0].time==oldest) return false;
   return ScanRange(bars,count,first,limit,band);
}

// Closed intervals are cached. Live intervals use the current M1 bar's
// evolving high and low, never the active chart timeframe.
bool MinuteBand(const int slot,const datetime first,const datetime limit,
                const datetime now,Extremes &band)
{
   if(first>=now+1 || first>=limit) return false;
   if(cache[slot].first==first && cache[slot].limit==limit)
   {
      band=cache[slot].band;
      return true;
   }
   datetime until=(now<limit ? now+1 : limit);
   if(!ReadBand(PERIOD_M1,first,until,band)) return false;
   if(now>=limit)
   {
      cache[slot].first=first;
      cache[slot].limit=limit;
      cache[slot].band=band;
   }
   return true;
}

void SessionPair(const int slot,const datetime first,const datetime limit,const datetime now,
                 const datetime cutoffTime,const int kind,const string hi,const string lo)
{
   if(now<first) return;
   Extremes band;
   if(!MinuteBand(slot,first,limit,now,band))
   {
      pending=true;
      return;
   }
   AddLevel(hi,band.high,band.highAt,cutoffTime,kind);
   AddLevel(lo,band.low,band.lowAt,cutoffTime,kind);
}

// The broker candle is authoritative for PRICE. Lower timeframes only
// locate the first source candle. Never substitute a different price.
void PreviousPair(const int slot,const MqlRates &source,const datetime limit,
                  const datetime cutoffTime,const int kind,const string hi,const string lo)
{
   Extremes b;
   bool exact=MinuteBand(slot,source.time,limit,limit,b);
   if(exact) exact=SamePrice(b.high,source.high) && SamePrice(b.low,source.low);
   if(!exact)
   {
      cache[slot].first=0;
      pending=true;
      // MT5's maximum bars setting may limit old M1 history. An H1
      // fallback is only used if both extremes agree with the source.
      if(!ReadBand(PERIOD_H1,source.time,limit,b)) return;
      if(!SamePrice(b.high,source.high) || !SamePrice(b.low,source.low)) return;
      coarse=true;
   }
   AddLevel(hi,source.high,b.highAt,cutoffTime,kind);
   AddLevel(lo,source.low,b.lowAt,cutoffTime,kind);
}

void LongerPair(const ENUM_TIMEFRAMES tf,const int slot,const datetime today,
                const datetime endDate,const int kind,const string hi,const string lo)
{
   MqlRates pair[2];
   if(CopyRates(_Symbol,tf,0,2,pair)!=2 || !SeriesInfoInteger(_Symbol,tf,SERIES_SYNCHRONIZED))
   {
      pending=true;
      return;
   }
   MqlDateTime d,b;
   TimeToStruct(today,d);
   TimeToStruct(pair[1].time,b);
   if((tf==PERIOD_MN1 && (d.mon!=b.mon || d.year!=b.year)) ||
      (tf==PERIOD_W1 && FridayOfWeek(pair[1].time)!=FridayOfWeek(today)))
   {
      pending=true;
      return;
   }
   PreviousPair(slot,pair[0],pair[1].time,endDate+cutMinute*60,kind,hi,lo);
}

datetime MonthlyCutoffDay(const datetime today)
{
   if(manualEnd>0)
   {
      MqlDateTime a,b;
      TimeToStruct(manualEnd,a);
      TimeToStruct(today,b);
      if(a.mon==b.mon && a.year==b.year) return manualEnd;
   }
   return MonthEnd(today);
}

bool BuildLevels(const datetime now)
{
   MqlRates daily[];
   int want=SessionsToShow+(ShowDay ? 1 : 0);
   int n=CopyRates(_Symbol,PERIOD_D1,0,want,daily);
   if(n<1 || !SeriesInfoInteger(_Symbol,PERIOD_D1,SERIES_SYNCHRONIZED)) return false;
   datetime today=Midnight(daily[n-1].time);
   if(today!=Midnight(now)) return false; // wait for the new D1 candle
   used=0;
   pending=(n<want);
   coarse=false;
   dayCount=(n<SessionsToShow ? n : SessionsToShow);
   if(ShowMonth) LongerPair(PERIOD_MN1,0,today,MonthlyCutoffDay(today),KIND_MONTH,"PMoH","PMoL");
   if(ShowWeek) LongerPair(PERIOD_W1,1,today,FridayOfWeek(today),KIND_WEEK,"PWH","PWL");
   for(int i=0;i<dayCount;i++)
   {
      int pos=n-1-i;
      int slot=2+3*i;
      datetime day=Midnight(daily[pos].time);
      days[i]=day;
      datetime bell=day+openMinute*60;
      datetime stop=day+cutMinute*60;
      if(ShowDay && pos>0)
         PreviousPair(slot,daily[pos-1],daily[pos].time,stop,KIND_DAY,"YDH","YDL");
      if(ShowOvernight)
         SessionPair(slot+1,day+nightMinute*60,bell,now,stop,KIND_ON,"ONH","ONL");
      if(ShowPremarket)
         SessionPair(slot+2,bell-PremarketMinutes*60,bell,now,stop,KIND_PM,"PMH","PML");
   }
   return true;
}

// Object names are private to this instance. ObjectCreate also updates
// both anchor points of an existing object without deleting it first.
string Key(const string tag,const int i)
{
   return prefix+tag+IntegerToString(i);
}

void Prepare(const string key,const color ink,const bool behind,const string tip)
{
   ObjectSetInteger(0,key,OBJPROP_COLOR,ink);
   ObjectSetInteger(0,key,OBJPROP_SELECTABLE,false);
   ObjectSetInteger(0,key,OBJPROP_HIDDEN,true);
   ObjectSetInteger(0,key,OBJPROP_BACK,behind);
   ObjectSetString(0,key,OBJPROP_TOOLTIP,tip);
}

string Caption(const int i)
{
   string s=levels[i].label;
   if(ShowPrices) s+="   "+DoubleToString(levels[i].price,_Digits);
   return s;
}

string Description(const int i)
{
   return levels[i].label+"   "+DoubleToString(levels[i].price,_Digits)+"\n"+
          TimeToString(levels[i].begin,TIME_DATE|TIME_MINUTES)+"  -  "+
          TimeToString(levels[i].end,TIME_DATE|TIME_MINUTES);
}

void PaintLines()
{
   for(int i=0;i<used;i++)
   {
      string key=Key("L",i);
      int k=levels[i].tier;
      if(!ObjectCreate(0,key,OBJ_TREND,0,levels[i].begin,levels[i].price,
                       levels[i].end,levels[i].price)) continue;
      Prepare(key,pens[k].ink,true,Description(i));
      ObjectSetInteger(0,key,OBJPROP_RAY_LEFT,false);
      ObjectSetInteger(0,key,OBJPROP_RAY_RIGHT,false);
      ObjectSetInteger(0,key,OBJPROP_STYLE,pens[k].pattern);
      ObjectSetInteger(0,key,OBJPROP_WIDTH,pens[k].width);
   }
   for(int i=used;i<oldLines;i++) ObjectDelete(0,Key("L",i));
   oldLines=used;
}

void PaintSessions()
{
   double high=ChartGetDouble(0,CHART_PRICE_MAX,0);
   double low=ChartGetDouble(0,CHART_PRICE_MIN,0);
   for(int i=0;i<dayCount;i++)
   {
      datetime bell=days[i]+openMinute*60;
      datetime stop=days[i]+cutMinute*60;
      string key=Key("V",i);
      if(MarkOpen && ObjectCreate(0,key,OBJ_VLINE,0,bell,0))
      {
         Prepare(key,OpenColor,true,"NY open   "+NYOpen);
         ObjectSetInteger(0,key,OBJPROP_STYLE,STYLE_DASH);
         ObjectSetInteger(0,key,OBJPROP_RAY,false);
      }
      key=Key("B",i);
      if(ShadeWindow && high>low && ObjectCreate(0,key,OBJ_RECTANGLE,0,bell,high,stop,low))
      {
         Prepare(key,WindowColor,true,"NY open   "+NYOpen+" - "+Cutoff);
         ObjectSetInteger(0,key,OBJPROP_FILL,true);
      }
   }
   for(int i=dayCount;i<oldDays;i++)
   {
      if(MarkOpen) ObjectDelete(0,Key("V",i));
      if(ShadeWindow) ObjectDelete(0,Key("B",i));
   }
   oldDays=dayCount;
}

void PutText(const string key,const string value,const string tip,const color ink,
             const int x,const int y,const int size)
{
   if(!ObjectCreate(0,key,OBJ_LABEL,0,0,0)) return;
   Prepare(key,ink,false,tip);
   ObjectSetInteger(0,key,OBJPROP_CORNER,CORNER_LEFT_UPPER);
   ObjectSetInteger(0,key,OBJPROP_ANCHOR,ANCHOR_LEFT);
   ObjectSetInteger(0,key,OBJPROP_XDISTANCE,x);
   ObjectSetInteger(0,key,OBJPROP_YDISTANCE,y);
   ObjectSetString(0,key,OBJPROP_FONT,"Arial");
   ObjectSetInteger(0,key,OBJPROP_FONTSIZE,size);
   ObjectSetString(0,key,OBJPROP_TEXT,value);
}

void Status(const string s)
{
   if(note==s) return;
   note=s;
   if(s=="") ObjectDelete(0,prefix+"status");
   else
   {
      PutText(prefix+"status",s,s,clrDarkOrange,10,38,9);
      Print("NY Open Levels | ",s);
   }
}

struct TagBox
{
   int index,x,y,w;
};

// Only the captions are positioned in pixels. Price and both time anchors
// remain fixed. When the end is offscreen, keep the caption in view.
void PaintLabels()
{
   int width=(int)ChartGetInteger(0,CHART_WIDTH_IN_PIXELS,0);
   int height=(int)ChartGetInteger(0,CHART_HEIGHT_IN_PIXELS,0);
   if(width<32 || height<32) return;
   int sub=0;
   datetime leftTime=0,rightTime=0;
   double refPrice;
   bool leftOK=ChartXYToTimePrice(0,1,height/2,sub,leftTime,refPrice);
   bool rightOK=ChartXYToTimePrice(0,width-2,height/2,sub,rightTime,refPrice);
   double topPrice=ChartGetDouble(0,CHART_PRICE_MAX,0);
   double bottomPrice=ChartGetDouble(0,CHART_PRICE_MIN,0);
   TagBox boxes[256];
   int n=0;
   TextSetFont("Arial",-10*LabelSize,0,0);
   uint tw=0,th=0;
   TextGetSize("PMoH   88888.88",tw,th);
   int gap=(th>0 ? (int)th+3 : 2*LabelSize);
   for(int i=0;i<used;i++)
   {
      if(leftOK && levels[i].end<leftTime) continue;
      if(rightOK && levels[i].begin>rightTime) continue;
      datetime anchor=levels[i].end;
      if(rightOK && anchor>rightTime) anchor=rightTime;
      int px,py;
      if(!ChartTimePriceToXY(0,0,anchor,levels[i].price,px,py))
      {
         // Some terminals cannot map future timestamps in the shift area.
         if(topPrice<=bottomPrice) continue;
         py=(int)MathRound(height*(topPrice-levels[i].price)/(topPrice-bottomPrice));
         px=width-2;
      }
      if(px<0 || py<0 || py>height) continue;
      if(px>width-2) px=width-2;
      string caption=Caption(i);
      if(!TextGetSize(caption,tw,th)) tw=(uint)(LabelSize*StringLen(caption));
      int w=(int)tw+8;
      int x=px+6;
      if(x+w>width)
      {
         x=px-w;
         py-=gap/2;
      }
      if(x<4) x=4;
      if(py<gap/2) py=gap/2;
      if(py>height-gap/2) py=height-gap/2;
      int j=n;
      while(j>0 && boxes[j-1].y>py) { boxes[j]=boxes[j-1]; j--; }
      boxes[j].index=i;
      boxes[j].x=x;
      boxes[j].y=py;
      boxes[j].w=w;
      n++;
   }
   // Stagger nearby captions only. Never change or round the line price.
   for(int i=1;i<n;i++)
      for(int j=0;j<i;j++)
         if(boxes[i].x<boxes[j].x+boxes[j].w && boxes[j].x<boxes[i].x+boxes[i].w &&
            boxes[i].y<boxes[j].y+gap)
            boxes[i].y=boxes[j].y+gap;
   for(int i=n-1;i>=0;i--)
   {
      if(boxes[i].y>height-gap/2) boxes[i].y=height-gap/2;
      for(int j=n-1;j>i;j--)
         if(boxes[i].x<boxes[j].x+boxes[j].w && boxes[j].x<boxes[i].x+boxes[i].w &&
            boxes[i].y>boxes[j].y-gap)
            boxes[i].y=boxes[j].y-gap;
      int k=boxes[i].index;
      PutText(Key("T",i),Caption(k),Description(k),pens[levels[k].tier].ink,
              boxes[i].x,(int)MathMax(gap/2,boxes[i].y),LabelSize);
   }
   for(int i=n;i<oldLabels;i++) ObjectDelete(0,Key("T",i));
   oldLabels=n;
}

string painted="";
datetime lastBar=0;
double lastTop=0.0,lastBottom=0.0;
long lastLeft=-1;

// Auto-scaling can change the price-to-pixel mapping between new bars.
void CheckScale()
{
   if(!ready || dayCount<1) return;
   double top=ChartGetDouble(0,CHART_PRICE_MAX,0);
   double bottom=ChartGetDouble(0,CHART_PRICE_MIN,0);
   long left=ChartGetInteger(0,CHART_FIRST_VISIBLE_BAR,0);
   if(top==lastTop && bottom==lastBottom && left==lastLeft) return;
   lastTop=top;
   lastBottom=bottom;
   lastLeft=left;
   if(ShadeWindow) PaintSessions();
   PaintLabels();
}

string Fingerprint()
{
   string result=IntegerToString(dayCount);
   for(int i=0;i<dayCount;i++) result+="|"+IntegerToString((long)days[i]);
   for(int i=0;i<used;i++)
      result+="|"+Caption(i)+":"+DoubleToString(levels[i].price,_Digits)+":"+
              IntegerToString((long)levels[i].begin)+":"+IntegerToString((long)levels[i].end);
   return result;
}

void Refresh(const bool force)
{
   if(!ready) return;
   MqlTick tick;
   if(!SymbolInfoTick(_Symbol,tick) || tick.time<=0)
   {
      pending=true;
      Status("NY levels | Waiting for a quote");
      return;
   }
   ulong ms=GetTickCount64();
   bool retry=(pending && ms>=retryAt);
   bool periodic=(ms>=refreshAt);
   bool nextDay=(dayCount==0 || days[0]!=Midnight(tick.time));
   bool live=((ShowOvernight || ShowPremarket) &&
              tick.time<=Midnight(tick.time)+openMinute*60);
   bool crossed=(lastQuote<Midnight(tick.time)+openMinute*60 &&
                 tick.time>=Midnight(tick.time)+openMinute*60);
   bool newQuote=(lastQuote!=(long)tick.time);
   if(!force && !retry && !periodic)
   {
      if(nextDay && ms<retryAt) return;
      if(!nextDay && (!newQuote || (!live && !crossed))) return;
   }
   if(force || periodic || nextDay)
   {
      ClearCache();
      refreshAt=ms+300000;
   }
   lastQuote=(long)tick.time;
   if(!BuildLevels(tick.time))
   {
      pending=true;
      retryAt=ms+2000;
      Status("NY levels | Loading broker candles");
      return;
   }
   retryAt=ms+(coarse ? 30000 : 3000);
   if(coarse) Status("NY levels | Limited M1 history. Some starts use H1. Check Max bars in chart.");
   else if(pending) Status("NY levels | Waiting for history. Check M1 data and Max bars in chart.");
   else Status("");
   string signature=Fingerprint();
   if(force || periodic || painted!=signature)
   {
      painted=signature;
      PaintSessions();
      PaintLines();
      PaintLabels();
      ChartRedraw(0);
   }
}

int OnInit()
{
   openMinute=ParseClock(NYOpen);
   nightMinute=ParseClock(OvernightStart);
   cutMinute=ParseClock(Cutoff);
   if(openMinute<0 || nightMinute<0 || cutMinute<0 ||
      nightMinute>=openMinute || cutMinute<=openMinute ||
      PremarketMinutes<1 || PremarketMinutes>openMinute)
   {
      Print("NY Open Levels | Use HH:MM and keep both start times before the open and the cutoff after it on the same day.");
      return INIT_PARAMETERS_INCORRECT;
   }
   if(SessionsToShow<1 || SessionsToShow>20 || LabelSize<6 || LabelSize>30 ||
      DayWidth<1 || DayWidth>5 || MonthWidth<1 || MonthWidth>5 ||
      WeekWidth<1 || WeekWidth>5 || OvernightWidth<1 || OvernightWidth>5 ||
      PremarketWidth<1 || PremarketWidth>5)
   {
      Print("NY Open Levels | Sessions 1-20, label size 6-30, line widths 1-5.");
      return INIT_PARAMETERS_INCORRECT;
   }
   manualEnd=0;
   if(MonthEndOverride!="")
   {
      manualEnd=StringToTime(MonthEndOverride);
      if(manualEnd<=0 || TimeToString(manualEnd,TIME_DATE)!=MonthEndOverride)
      {
         Print("NY Open Levels | Month-end override must be YYYY.MM.DD or empty.");
         return INIT_PARAMETERS_INCORRECT;
      }
   }
   if(!SetIndexBuffer(0,emptyBuffer,INDICATOR_DATA)) return INIT_FAILED;
   PlotIndexSetInteger(0,PLOT_SHOW_DATA,false);
   IndicatorSetString(INDICATOR_SHORTNAME,"NY Open Levels ("+NYOpen+")");
   IndicatorSetInteger(INDICATOR_DIGITS,_Digits);
   SetPen(KIND_DAY,DayColor,DayStyle,DayWidth);
   SetPen(KIND_WEEK,WeekColor,WeekStyle,WeekWidth);
   SetPen(KIND_MONTH,MonthColor,MonthStyle,MonthWidth);
   SetPen(KIND_PM,PremarketColor,PremarketStyle,PremarketWidth);
   SetPen(KIND_ON,OvernightColor,OvernightStyle,OvernightWidth);
   prefix="NYLV_"+IntegerToString((long)GetTickCount64())+"_"+
          IntegerToString((long)GetMicrosecondCount())+"_";
   if(!EventSetTimer(1)) return INIT_FAILED;
   ready=true;
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   ready=false;
   EventKillTimer();
   if(StringLen(prefix)>0) ObjectsDeleteAll(0,prefix,0,-1);
   ChartRedraw(0);
}

int OnCalculate(const int rates_total,const int prev_calculated,
                const datetime &time[],const double &open[],const double &high[],
                const double &low[],const double &close[],const long &tick_volume[],
                const long &volume[],const int &spread[])
{
   if(rates_total<1) return 0;
   if(prev_calculated==0) ArrayInitialize(emptyBuffer,EMPTY_VALUE);
   else if(rates_total>prev_calculated)
      ArrayFill(emptyBuffer,prev_calculated,rates_total-prev_calculated,EMPTY_VALUE);
   Refresh(prev_calculated==0);
   datetime current=time[ArrayGetAsSeries(time) ? 0 : rates_total-1];
   if(current!=lastBar)
   {
      lastBar=current;
      if(prev_calculated>0) PaintLabels();
   }
   return rates_total;
}

void OnTimer()
{
   Refresh(false);
   CheckScale();
}

void OnChartEvent(const int id,const long &lparam,const double &dparam,const string &sparam)
{
   if(id!=CHARTEVENT_CHART_CHANGE || !ready || dayCount<1) return;
   if(ShadeWindow) PaintSessions();
   PaintLabels();
}
