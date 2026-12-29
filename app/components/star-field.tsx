/** 装饰性星图。固定坐标让服务端与浏览器的首帧保持一致。 */
export default function StarField() {
  return (
    <svg
      className="star-field"
      viewBox="0 0 680 360"
      preserveAspectRatio="xMaxYMax slice"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <radialGradient id="dusk" cx=".65" cy=".9" r=".78">
          <stop stopColor="#ffb69e" />
          <stop offset=".27" stopColor="#b48aef" />
          <stop offset=".63" stopColor="#6559dc" />
          <stop offset="1" stopColor="#363498" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="fade">
          <stop stopColor="white" stopOpacity="0" />
          <stop offset=".42" stopColor="white" />
        </linearGradient>
        <mask id="horizon">
          <rect width="680" height="360" fill="url(#fade)" />
        </mask>
        <linearGradient id="comet" x1="0" y1="1" x2="1" y2="0">
          <stop stopColor="#fff" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <path id="spark" d="M0-10Q1-1 8 0Q1 1 0 10Q-1 1-8 0Q-1-1 0-10" fill="#ffedbd" />
        <pattern id="dust" width="157" height="133" patternUnits="userSpaceOnUse" fill="white">
          <circle cx="35" cy="23" r="1" />
          <circle cx="68" cy="71" r=".9" opacity=".6" />
          <circle cx="125" cy="120" r=".8" />
          <circle cx="93" cy="43" r=".6" />
          <circle cx="12" cy="89" r="1.3" opacity=".5" />
          <circle cx="137" cy="57" r="1.2" />
          <circle cx="84" cy="12" r=".7" />
        </pattern>
      </defs>
      <g mask="url(#horizon)">
        <rect width="680" height="360" fill="url(#dusk)" />
        <rect width="680" height="300" fill="url(#dust)" />
        <g fill="none" stroke="#fff" strokeWidth=".9">
          <circle cx="461" cy="181" r="148" opacity=".16" />
          <circle cx="461" cy="181" r="175" strokeDasharray="1 6" opacity=".52" />
          <path d="M172 228 269 153 358 179 426 95 498 126 581 80 616 111" opacity=".45" />
          <path d="M207 285Q373 210 666 22" strokeDasharray="4 6" opacity=".5" />
        </g>
        <g fill="white">
          {[
            [172, 228],
            [269, 153],
            [358, 179],
            [426, 95],
            [498, 126],
            [581, 80],
            [616, 111],
          ].map(([x, y]) => (
            <g key={x}>
              <circle cx={x} cy={y} r="7" opacity=".12" />
              <circle cx={x} cy={y} r="2.7" />
            </g>
          ))}
        </g>
        <path d="M348 104 528 10 350 108Z" fill="url(#comet)" />
        <use href="#spark" transform="translate(348 106) scale(1.4)" />
        <use href="#spark" transform="translate(208 67) scale(.65)" />
        <use href="#spark" x="605" y="182" />
        <circle cx="514" cy="188" r="44" fill="#fff0c7" opacity=".15" />
        <path d="M524 154a35 35 0 1 0 24 48 32 32 0 0 1-24-48" fill="#fff2cc" />
        <path fill="#5751b2" d="m0 323 187-62 63 14 98-44 80 37 70-16 44 9 95-60 43 12v147H0Z" />
        <path fill="#3d3998" d="M0 314 165 291 282 313 372 272 439 286 523 273 680 231V360H0Z" />
        <path fill="#242467" d="M0 330Q96 267 267 321T542 296Q604 264 680 263V360H0Z" />
        <g transform="translate(413 286)" fill="#191b52">
          <path d="M-52 7v-52a52 52 0 0 1 104 0V7ZM-58-44h116v8H-58z" />
          <path d="M-24-46Q-26-86 5-97Q-15-93-18-46Z" fill="#9681ea" />
          <path d="m-6-72 43-42 14 14-48 45Z" />
          <path d="m32-112 7-7 17 17-7 7Z" />
          <path d="M-64 4h128v10H-64zM-59 12H59v47H-59z" />
          <path d="M-41-25h6v15h-6zm13 0h6v15h-6zM9 17h16v10H9zm24 0h16v10H33z" fill="#ffdc95" />
        </g>
        <path d="M0 360V316Q190 389 331 327Q408 301 502 320T680 309V360" fill="#191b52" />
        <path d="M500 360Q555 314 680 291V360" fill="#121743" />
        <g fill="#121743">
          {[567, 582, 603, 640, 654, 675].map((x, i) => (
            <path
              key={x}
              transform={`translate(${x} ${343 - i * 8}) scale(${0.7 + (i % 3) * 0.24})`}
              d="M0-65-10-37H-6L-15-20H-10L-20 0H20L10-20H15L6-37H10Z"
            />
          ))}
        </g>
      </g>
    </svg>
  );
}
