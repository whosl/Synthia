# NS16550A 兼容 UART 常量附录

- 文档编号：UART-16550-CONST；版本 1.0（2026-11-13）
- 与《01-开发技术要求》同等约束力。**权威性：寄存器语义按 NS16550A/PC16550D 公开数据手册及本子题冻结口径；出入按阻塞上报。** 保险丝：TST 场景全覆盖 + 黄金侧四步双暴露
- 期望值一律由 TB 独立串行代理/软件参考模型生成，本文不预置数据向量

## A.1 寄存器映射（hb_addr[2:0]，DLAB=LCR bit7）

| 偏移 | DLAB=0 读 | DLAB=0 写 | DLAB=1 读 | DLAB=1 写 |
|---|---|---|---|---|
| 0x0 | RBR（接收缓冲，读清 DR 与超时定时） | THR（发送保持） | DLL | DLL |
| 0x1 | IER | IER | DLM | DLM |
| 0x2 | IIR（读：最高优先级挂起源编码，特定源读清） | FCR | IIR | FCR |
| 0x3 | LCR | LCR | LCR | LCR |
| 0x4 | MCR | MCR | MCR | MCR |
| 0x5 | LSR（读清 bit1 OE/bit2 PE/bit3 FE/bit4 BI） | —（写忽略） | LSR | — |
| 0x6 | MSR（读清 bit3:0 delta） | — | MSR | — |
| 0x7 | SCR | SCR | SCR | SCR |

## A.2 寄存器位定义

**IER**（复位 0x00）：bit0 RDA 使能 / bit1 THRE 使能 / bit2 RLS 使能 / bit3 MS 使能 / bit7:4 保留写 0。

**IIR**（读，**复位 0xC1**（勘误 E1））：bit0=0 有挂起 / =1 无挂起；bit3:1 编码见 A.6；**bit7:6 恒 11**（勘误 E1：恒 FIFO）；bit5:4 保留 0。**读清**：THRE 源在 IIR 读后撤销（若 THRE 仍为最高优先级源）。

**FCR**（只写）：bit0 FIFO 使能（**勘误 E1：恒 FIFO 形态——写 1 装载触发级，无 0/1 切换语义，bit0=0 行为不定义不测**）；bit1 RX FIFO 复位（自清）；bit2 TX FIFO 复位（自清）；bit3 保留写 0；bit7:6 触发级（00=1 字节 / 01=4 / 10=8 / 11=14）。

**LCR**（复位 0x00）：bit1:0 字长（00=5 / 01=6 / 10=7 / 11=8）；bit2 停止（0=1 停止位；1=2 停止位，5 位字长时为 1.5）；bit3 PEN 校验使能；bit4 EPS 偶校验（0=奇）；bit5 SP 粘附校验（PEN+SP：校验位恒 = ~EPS；无 PEN 时 SP 强制校验位恒定并仍发射）；bit6 BC 断路（置 1 期间 stx 强制低，恢复发送已编排字节）；bit7 DLAB。

**MCR**（复位 0x00）：bit0 DTR / bit1 RTS / bit2 OUT1 / bit3 OUT2（内部信号，无引脚）/ bit4 LOOP 回环；bit7:5 保留写 0。**回环语义**（LOOP=1）：stx 输出恒 1（外部线静默）；srx 输入被内部 TX 移位流替换；RTS→CTS、DTR→DSR、OUT1→RI、OUT2→DCD 本地短接，MSR 反映短接值并产生 delta。

**LSR**（读，复位 0x60）：bit0 DR（RBR/FIFO 有数据；RBR 读后按剩余量置清）；bit1 OE 溢出（读 LSR 清）；bit2 PE / bit3 FE / bit4 BI（读 LSR 清；**FIFO 模式下随差错字节到达 FIFO 顶部时呈现**，16450 模式即时）；bit5 THRE（THR/TX FIFO 空）；bit6 TEMT（THRE 且移位器空）；bit7 FIFO 差错（FIFO 模式 = FIFO 内存在差错字节；16450 模式恒 0）。

**MSR**（读，复位 0x00 无 delta）：bit0 DCTS / bit1 DDSR / bit2 TERI（**RI 任一边沿**，勘误 E3）/ bit3 DDCD（delta 读清）；bit4 CTS / bit5 DSR / bit6 RI / bit7 DCD（当前电平）。

**SCR**（复位 0x00）：全读写无副作用。

## A.3 分频与字格式


- 修复待定项：C2（FCR 使能是否清 FIFO）/C3（RDA 撤销口径）按当前口径冻结，黄金首轮实测证据后裁定（2026-11-13）
- divisor = DLM×256 + DLL（16 位，有效域 1..65535；0 为非法配置、行为不定义不测）
- 波特 = clk / (16 × divisor)；位宽 T_bit = 16×divisor 个 clk 周期
- 发送帧：起始位 0 + 数据 LSB 先行（5-8 位）+（PEN 时）校验位 + 停止位（1/1.5/2）；空闲与停止位恒 1
- 校验位：偶（EPS=1）= 数据+校验共偶数个 1；奇（EPS=0）= 奇数个 1；粘附（SP=1）= 恒 ~EPS
- 16450 模式与 FIFO 模式字格式同（格式由 LCR 唯一决定）

## A.4 FIFO 规格

- RX/TX 各 16 字节，复位清空；FCR bit0 0→1 同时清空两 FIFO
- 触发级（FCR bit7:6）：00→1 / 01→4 / 10→8 / 11→14 字节——RX FIFO **达到**触发级 → RDA 中断源有效；**降至低于触发级** → 撤销；再次达到触发级 → 重新触发（读 RBR 使 FIFO 跨越触发级边界驱动上述转移）
- RX FIFO 满（16 字节驻留）后新字节**丢弃**并置 OE
- **字符超时**：条件 = FIFO 非空 ∧ 低于触发级 ∧ 自上次 RX 字符结束（停止位中点采样拍）起超过 **4 个字符时间**（字符时间 = 起始+数据+校验+停止位总位数的 T_bit 数，按当前 LCR 计算）；触发后读任一 FIFO 字节或 FIFO 达到触发级即清定时重开始
- TX FIFO：写入即排队；THRE = FIFO 空；FIFO 满时写 THR 丢弃（OQ-002）

## A.5 接收采样规则

- RX 空闲为高；起始位检测 = 采样到低后于第 8 拍（半位）复核仍低才确认（伪起始抑制）
- 每数据/校验/停止位于位窗内第 7/8/9 拍三取二判决
- 帧错 = 停止位判决为 0；断路 = 起始+数据+校验全 0 且停止位 0；校验错按 A.3 期望比对
- RX 输入经两级同步器后进入采样逻辑（REL-001 唯一允许结构）

## A.6 中断优先级与 IIR 编码（高→低）

| 优先级 | 源 | 触发条件 | IIR[3:1] | IIR 完整值（FIFO 模式） | 撤销/清 |
|---|---|---|---|---|---|
| 1 | RLS | OE/PE/FE/BI 任一置位 | 011 | 0xC6 | 读 LSR |
| 2 | RDA | FIFO 达触发级；16450 模式 = DR 置位 | 010 | 0xC4 | FIFO 降至 0（FIFO 模式）/读 RBR（16450） |
| 2' | 字符超时 | A.4 超时条件 | 110 | 0xCC | 读任一 FIFO 字节 |
| 3 | THRE | THR/TX FIFO 空（复位后即有效） | 001 | 0xC2 | 写 THR 或读 IIR（且仍为空时不再立即重触发直至下次写入后空） |
| 4 | MS | MSR delta 任一 | 000 | 0xC0 | 读 MSR |

- ~~16450 模式 IIR 行~~（勘误 E1：随范围裁剪移除）
- int_o = (最高优先级未屏蔽源有效) 电平；多源并存时 IIR 呈现最高优先级，低优先级在高优先级被服务（撤销）后接管

## A.7 复位值汇总

| 寄存器 | 复位值 |
|---|---|
| IER / MCR / SCR / MSR(delta) | 0x00 |
| LCR | 0x03（8N1 上电默认；勘误 E2） |
| IIR | 0xC1（恒 FIFO、无挂起；勘误 E1） |
| LSR | 0x60（THRE=TEMT=1，余 0） |
| DLL/DLM | 0x00（非法分频，软件须先编程；行为不测） |
| FIFO | 清空；触发级未装载（默认 1 字节口径） |
| stx / int_o | 1 / 0 |

## A.8 器件与约束

- xc7k160tffg676-1；XDC clock-only：

```tcl
create_clock -period 20.000 -name clk_sys -waveform {0.000 10.000} [get_ports clk]
```
